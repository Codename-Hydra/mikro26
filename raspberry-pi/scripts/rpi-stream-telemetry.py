#!/usr/bin/env python3
"""Atomic tmpfs telemetry writer for the Raspberry Pi FFmpeg drawtext OSD."""

import argparse
import glob
import json
import os
import re
import signal
import subprocess
import sys
import threading
import time

DEFAULT_OUTPUT = "/run/rpi-stream/telemetry.txt"
PIR_RUNTIME_PATH = "/run/rpi-stream/pir.json"
PIR_STATE_PATH = "/var/lib/rpi-monitor/pir-state.json"
GPU_STATS_PATH = "/sys/devices/platform/axi/1002000000.v3d/gpu_stats"
IIO_GLOB = "/sys/bus/iio/devices/iio:device*"
DHT_STALE_SEC = 30.0
STOP = False


def _handle_signal(_signum, _frame):
    global STOP
    STOP = True


def discover_hwmon():
    """Map hwmon driver names (cpu_thermal, pwmfan, rpi_volt) to sysfs directories."""
    mapping = {}
    for hw_dir in sorted(glob.glob("/sys/class/hwmon/hwmon*")):
        try:
            with open(os.path.join(hw_dir, "name"), "r", encoding="utf-8") as fh:
                name = fh.read().strip()
            if name and name not in mapping:
                mapping[name] = hw_dir
        except OSError:
            continue
    return mapping


def _read_first_line(path):
    try:
        with open(path, "r", encoding="utf-8") as fh:
            return fh.read().strip()
    except OSError:
        return None


def _run_vcgencmd(args):
    try:
        res = subprocess.run(
            ["vcgencmd", *args],
            capture_output=True,
            text=True,
            timeout=2.0,
            check=False,
        )
        return res.stdout if res.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def read_cpu_times():
    """Return (idle_all, total) jiffies from /proc/stat."""
    try:
        with open("/proc/stat", "r", encoding="utf-8") as fh:
            parts = fh.readline().split()
        if not parts or parts[0] != "cpu":
            return None
        vals = [int(x) for x in parts[1:]]
        idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
        return idle, sum(vals)
    except (OSError, ValueError, IndexError):
        return None


def compute_cpu_pct(prev, curr):
    if not prev or not curr:
        return None
    d_total = curr[1] - prev[1]
    d_idle = curr[0] - prev[0]
    if d_total <= 0:
        return 0.0
    return max(0.0, min(100.0, (1.0 - d_idle / d_total) * 100.0))


def read_ram_usage():
    """Return (used_gb, total_gb, pct) using MiB/GiB semantics from /proc/meminfo."""
    info = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as fh:
            for line in fh:
                key, _, rest = line.partition(":")
                if key in ("MemTotal", "MemAvailable", "MemFree"):
                    info[key] = int(rest.strip().split()[0])
    except (OSError, ValueError, IndexError):
        return None
    total_kb = info.get("MemTotal")
    avail_kb = info.get("MemAvailable", info.get("MemFree"))
    if not total_kb or avail_kb is None:
        return None
    used_kb = max(0, total_kb - avail_kb)
    gib = 1024.0 * 1024.0
    return used_kb / gib, total_kb / gib, (used_kb * 100.0 / total_kb)


def read_gpu_stats():
    """Read V3D kernel queue counters: (timestamp_ns, {queue: runtime_ns})."""
    try:
        with open(GPU_STATS_PATH, "r", encoding="utf-8") as fh:
            lines = fh.read().strip().splitlines()
    except OSError:
        return None
    if len(lines) < 2:
        return None
    ts_ns = None
    queues = {}
    for line in lines[1:]:
        parts = line.split()
        if len(parts) < 4:
            continue
        qname = parts[0]
        ts_ns = int(parts[1])
        queues[qname] = int(parts[3])
    return (ts_ns, queues) if ts_ns is not None else None


def compute_gpu_pct(prev, curr):
    if not prev or not curr:
        return 0.0
    dt = curr[0] - prev[0]
    if dt <= 0:
        return 0.0
    max_dr = 0
    for qname, rt in curr[1].items():
        dr = rt - prev[1].get(qname, rt)
        if dr > max_dr:
            max_dr = dr
    return max(0.0, min(100.0, (max_dr * 100.0) / dt))


def read_gpu_clock_mhz():
    out = _run_vcgencmd(["measure_clock", "v3d"])
    m = re.search(r"=(\d+)", out)
    if not m:
        return None
    return round(int(m.group(1)) / 1_000_000)


def read_voltages(hwmon):
    """Return (ext5v, core_v, undervolt_alarm)."""
    out = _run_vcgencmd(["pmic_read_adc"])
    ext5v = None
    core_v = None
    m5 = re.search(r"EXT5V_V\s+volt\(\d+\)=([0-9.]+)V", out)
    if m5:
        ext5v = float(m5.group(1))
    mc = re.search(r"VDD_CORE_V\s+volt\(\d+\)=([0-9.]+)V", out)
    if mc:
        core_v = float(mc.group(1))
    else:
        vout = _run_vcgencmd(["measure_volts", "core"])
        mv = re.search(r"volt=([0-9.]+)V", vout)
        if mv:
            core_v = float(mv.group(1))

    alarm_raw = None
    volt_dir = hwmon.get("rpi_volt")
    if volt_dir:
        alarm_raw = _read_first_line(os.path.join(volt_dir, "in0_lcrit_alarm"))
    undervolt = alarm_raw is not None and alarm_raw != "0"
    return ext5v, core_v, undervolt


def read_temp_c(hwmon):
    therm_dir = hwmon.get("cpu_thermal")
    if therm_dir:
        raw = _read_first_line(os.path.join(therm_dir, "temp1_input"))
        if raw is not None:
            try:
                return int(raw) / 1000.0
            except ValueError:
                pass
    out = _run_vcgencmd(["measure_temp"])
    m = re.search(r"temp=([0-9.]+)", out)
    return float(m.group(1)) if m else None


def read_fan(hwmon):
    fan_dir = hwmon.get("pwmfan")
    if not fan_dir:
        return None, None
    rpm_raw = _read_first_line(os.path.join(fan_dir, "fan1_input"))
    pwm_raw = _read_first_line(os.path.join(fan_dir, "pwm1"))
    rpm = int(rpm_raw) if rpm_raw and rpm_raw.isdigit() else None
    pwm_pct = round(int(pwm_raw) * 100 / 255) if pwm_raw and pwm_raw.isdigit() else None
    return rpm, pwm_pct


def find_dht11_iio_dir():
    """Return sysfs IIO directory for the kernel dht11@N sensor, if loaded."""
    for dev_dir in sorted(glob.glob(IIO_GLOB)):
        name = _read_first_line(os.path.join(dev_dir, "name"))
        if name and "dht11" in name.lower():
            return dev_dir
    return None


class Dht11Reader:
    """Non-blocking cached reader for kernel IIO DHT11 sensor (~1s blocking on timeout)."""

    def __init__(self, poll_interval=3.0, stale_sec=DHT_STALE_SEC):
        self.poll_interval = poll_interval
        self.stale_sec = stale_sec
        self._lock = threading.Lock()
        self._temp_c = None
        self._rh_pct = None
        self._updated_mono = None
        self._iio_dir = None

    def poll_once(self):
        if not self._iio_dir or not os.path.isdir(self._iio_dir):
            self._iio_dir = find_dht11_iio_dir()
        if not self._iio_dir:
            return False

        temp_raw = _read_first_line(os.path.join(self._iio_dir, "in_temp_input"))
        if temp_raw is None:
            return False
        rh_raw = _read_first_line(os.path.join(self._iio_dir, "in_humidityrelative_input"))
        if rh_raw is None:
            return False

        try:
            temp_c = int(temp_raw) / 1000.0
            rh_pct = int(rh_raw) / 1000.0
        except ValueError:
            return False

        if not (-20.0 <= temp_c <= 80.0 and 0.0 <= rh_pct <= 100.0):
            return False

        with self._lock:
            self._temp_c = temp_c
            self._rh_pct = rh_pct
            self._updated_mono = time.monotonic()
        return True

    def start_background(self):
        def _loop():
            while not STOP:
                self.poll_once()
                deadline = time.monotonic() + self.poll_interval
                while not STOP and time.monotonic() < deadline:
                    time.sleep(min(0.25, max(0.05, deadline - time.monotonic())))

        t = threading.Thread(target=_loop, name="dht11-poller", daemon=True)
        t.start()
        return t

    def get_status(self):
        with self._lock:
            if self._updated_mono is None:
                return "n/a"
            if (time.monotonic() - self._updated_mono) > self.stale_sec:
                return "n/a"
            return f"{self._temp_c:.1f}\u00b0C / {self._rh_pct:.0f}% RH"


def read_pir_status():
    """Return formatted elapsed-time string for the latest PIR motion event."""
    for path in (PIR_RUNTIME_PATH, PIR_STATE_PATH):
        try:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        if data.get("active"):
            return "0s ago (ACTIVE)"
        last_ts = data.get("last_event_ts")
        if last_ts is None:
            return "No event yet"
        elapsed = max(0, int(time.time() - float(last_ts)))
        if elapsed < 60:
            return f"{elapsed}s ago"
        if elapsed < 3600:
            return f"{elapsed // 60}m {elapsed % 60:02d}s ago"
        if elapsed < 86400:
            return f"{elapsed // 3600}h {(elapsed % 3600) // 60:02d}m ago"
        return f"{elapsed // 86400}d {(elapsed % 86400) // 3600:02d}h ago"
    return "No event yet"


def format_telemetry(cpu_pct, ram, gpu_pct, gpu_mhz, volts, temp_c, fan, dht_status, pir_status):
    cpu_line = f"CPU : {cpu_pct:5.1f}%" if cpu_pct is not None else "CPU : n/a"

    if ram:
        used_gb, total_gb, ram_pct = ram
        ram_line = f"RAM : {used_gb:.2f}/{total_gb:.2f} GB ({ram_pct:.0f}%)"
    else:
        ram_line = "RAM : n/a"

    if gpu_mhz is not None:
        gpu_line = f"GPU : {gpu_pct:5.1f}% ({gpu_mhz}MHz)"
    else:
        gpu_line = f"GPU : {gpu_pct:5.1f}%"

    ext5v, core_v, undervolt = volts
    warn = "!" if undervolt else ""
    if ext5v is not None and core_v is not None:
        volt_line = f"VOLT: {ext5v:.2f}V{warn} (Core {core_v:.2f}V)"
    elif ext5v is not None:
        volt_line = f"VOLT: {ext5v:.2f}V{warn}"
    elif core_v is not None:
        volt_line = f"VOLT: Core {core_v:.2f}V{warn}"
    else:
        volt_line = "VOLT: n/a"

    temp_line = f"TEMP: {temp_c:4.1f}\u00b0C" if temp_c is not None else "TEMP: n/a"

    rpm, pwm_pct = fan
    fan_line = (
        f"FAN : {rpm} RPM ({pwm_pct}%)"
        if rpm is not None and pwm_pct is not None
        else (f"FAN : {rpm} RPM" if rpm is not None else "FAN : n/a")
    )
    dht_line = f"DHT : {dht_status}"
    pir_line = f"PIR : {pir_status}"

    return "\n".join([cpu_line, ram_line, gpu_line, volt_line, temp_line, fan_line, dht_line, pir_line]) + "\n"


def atomic_write(path, content):
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o755, exist_ok=True)
    tmp_path = f"{path}.tmp.{os.getpid()}"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        fh.write(content)
    os.chmod(tmp_path, 0o644)
    os.replace(tmp_path, path)


def main():
    parser = argparse.ArgumentParser(description="Write Raspberry Pi live telemetry to tmpfs for ffmpeg drawtext.")
    parser.add_argument("--output", default=DEFAULT_OUTPUT, help="Output text file path")
    parser.add_argument("--interval", type=float, default=1.0, help="Refresh interval in seconds")
    parser.add_argument("--once", action="store_true", help="Sample once, write/print output, and exit")
    args = parser.parse_args()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    hwmon = discover_hwmon()
    dht = Dht11Reader(poll_interval=3.0, stale_sec=DHT_STALE_SEC)
    if args.once:
        dht.poll_once()
    else:
        dht.start_background()
    prev_cpu = read_cpu_times()
    prev_gpu = read_gpu_stats()
    time.sleep(0.25)

    while True:
        curr_cpu = read_cpu_times()
        curr_gpu = read_gpu_stats()
        if "cpu_thermal" not in hwmon or "pwmfan" not in hwmon:
            hwmon = discover_hwmon()

        cpu_pct = compute_cpu_pct(prev_cpu, curr_cpu)
        gpu_pct = compute_gpu_pct(prev_gpu, curr_gpu)
        prev_cpu = curr_cpu
        prev_gpu = curr_gpu

        text = format_telemetry(
            cpu_pct=cpu_pct,
            ram=read_ram_usage(),
            gpu_pct=gpu_pct,
            gpu_mhz=read_gpu_clock_mhz(),
            volts=read_voltages(hwmon),
            temp_c=read_temp_c(hwmon),
            fan=read_fan(hwmon),
            dht_status=dht.get_status(),
            pir_status=read_pir_status(),
        )
        atomic_write(args.output, text)

        if args.once:
            sys.stdout.write(text)
            return 0
        if STOP:
            return 0

        deadline = time.monotonic() + max(0.5, args.interval)
        while not STOP and time.monotonic() < deadline:
            time.sleep(min(0.25, max(0.05, deadline - time.monotonic())))
        if STOP:
            return 0


if __name__ == "__main__":
    sys.exit(main())
