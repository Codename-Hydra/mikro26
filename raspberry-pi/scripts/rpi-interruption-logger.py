#!/usr/bin/env python3
"""
Raspberry Pi 5 interruption forensic logger and continuous health monitor.
Captures hardware reset flags, PMIC power/voltage rails, throttling state,
thermals, memory, network/ZeroTier health, and clean-vs-unclean shutdown state
to both systemd-journald and fsynced plaintext logs.
"""

import argparse
import json
import os
import re
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone

STATE_DIR = "/var/lib/rpi-monitor"
STATE_FILE = os.path.join(STATE_DIR, "state.json")
HEARTBEAT_FILE = os.path.join(STATE_DIR, "heartbeat.json")
INTERRUPTION_LOG = "/var/log/rpi-interruption.log"
HEALTH_LOG = "/var/log/rpi-health.log"

SHUTDOWN_REQUESTED = False


def handle_signal(_signum, _frame):
    global SHUTDOWN_REQUESTED
    SHUTDOWN_REQUESTED = True


def utc_iso(ts=None):
    if ts is None:
        ts = time.time()
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def local_iso(ts=None):
    if ts is None:
        ts = time.time()
    return datetime.fromtimestamp(ts).astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")


def read_text(path, default=None):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            return f.read().strip()
    except OSError:
        return default


def run_cmd(cmd, timeout=3.0):
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout.strip(), p.stderr.strip()
    except Exception as exc:
        return -1, "", str(exc)


def atomic_write_json(path, payload):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(payload, f, sort_keys=True)
        f.write("\n")
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


def append_log_line(path, tag, msg):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    line = f"{utc_iso()} ({local_iso()}) [{tag}] {msg}\n"
    with open(path, "a", encoding="utf-8") as f:
        f.write(line)
        f.flush()
        os.fsync(f.fileno())
    # Also emit to systemd-journald
    run_cmd(["logger", "-t", tag, msg], timeout=2.0)


def decode_throttled(hex_val):
    try:
        val = int(hex_val, 16)
    except Exception:
        return []
    flags = {
        0x1: "UNDERVOLT_NOW",
        0x2: "ARM_FREQ_CAPPED_NOW",
        0x4: "THROTTLED_NOW",
        0x8: "SOFT_TEMP_LIMIT_NOW",
        0x10000: "UNDERVOLT_OCCURRED",
        0x20000: "ARM_FREQ_CAPPED_OCCURRED",
        0x40000: "THROTTLED_OCCURRED",
        0x80000: "SOFT_TEMP_LIMIT_OCCURRED",
    }
    return [name for bit, name in flags.items() if val & bit]


def get_pmic_metrics():
    rc, out, _ = run_cmd(["vcgencmd", "pmic_read_adc"])
    metrics = {}
    if rc == 0:
        for key in ("EXT5V_V", "VDD_CORE_V", "VDD_CORE_A", "3V3_SYS_V", "BATT_V"):
            m = re.search(rf"\b{key}\s+\S+=([0-9.]+)", out)
            if m:
                try:
                    metrics[key] = round(float(m.group(1)), 4)
                except ValueError:
                    pass
    return metrics


def get_vcgencmd_basics():
    res = {}
    rc, out, _ = run_cmd(["vcgencmd", "get_throttled"])
    if rc == 0 and "=" in out:
        th = out.split("=", 1)[1].strip()
        res["throttled"] = th
        res["throttledFlags"] = decode_throttled(th)
    rc, out, _ = run_cmd(["vcgencmd", "measure_temp"])
    if rc == 0:
        m = re.search(r"temp=([0-9.]+)", out)
        if m:
            res["tempC"] = float(m.group(1))
    rc, out, _ = run_cmd(["vcgencmd", "get_rsts"])
    if rc == 0 and "=" in out:
        res["rsts"] = out.split("=", 1)[1].strip()
    return res


def get_hwmon_metrics():
    out = {}
    for hw in sorted(os.listdir("/sys/class/hwmon")) if os.path.isdir("/sys/class/hwmon") else []:
        base = os.path.join("/sys/class/hwmon", hw)
        name = read_text(os.path.join(base, "name"))
        if name == "rpi_volt":
            val = read_text(os.path.join(base, "in0_lcrit_alarm"))
            if val is not None:
                out["rpiVoltAlarm"] = int(val)
        elif name == "pwmfan":
            val = read_text(os.path.join(base, "fan1_input"))
            if val is not None:
                out["fanRpm"] = int(val)
        elif name == "cpu_thermal":
            val = read_text(os.path.join(base, "temp1_input"))
            if val is not None:
                out["cpuThermalC"] = round(int(val) / 1000.0, 1)
    return out


def get_mem_and_load():
    info = {}
    mem = read_text("/proc/meminfo") or ""
    for k in ("MemTotal", "MemAvailable", "SwapTotal", "SwapFree"):
        m = re.search(rf"^{k}:\s+(\d+)\s+kB", mem, re.M)
        if m:
            info[k + "MB"] = round(int(m.group(1)) / 1024.0, 1)
    load = read_text("/proc/loadavg")
    if load:
        info["load1m"] = float(load.split()[0])
    try:
        st = os.statvfs("/")
        info["rootFreeGB"] = round((st.f_bavail * st.f_frsize) / (1024**3), 2)
    except OSError:
        pass
    return info


def get_default_gateway():
    rc, out, _ = run_cmd(["ip", "route", "show", "default"])
    if rc == 0:
        m = re.search(r"default via (\S+) dev (\S+)", out)
        if m:
            return m.group(1), m.group(2)
    return None, None


def get_network_metrics(check_gw_ping=False):
    eth_state = read_text("/sys/class/net/eth0/operstate", "missing")
    eth_carrier = read_text("/sys/class/net/eth0/carrier", "0")
    eth_speed = read_text("/sys/class/net/eth0/speed", "unknown")
    wlan_state = read_text("/sys/class/net/wlan0/operstate", "missing")
    gw_ip, gw_dev = get_default_gateway()

    res = {
        "eth0": eth_state,
        "eth0Carrier": eth_carrier,
        "eth0Speed": eth_speed,
        "wlan0": wlan_state,
        "gwIp": gw_ip,
        "gwDev": gw_dev,
    }

    if check_gw_ping and gw_ip:
        rc, out, _ = run_cmd(["ping", "-n", "-c", "1", "-W", "1", gw_ip], timeout=2.5)
        res["gwReachable"] = rc == 0
        m = re.search(r"time=([0-9.]+)\s*ms", out)
        if m:
            res["gwRttMs"] = round(float(m.group(1)), 1)

    rc, zt_info, _ = run_cmd(["zerotier-cli", "info"])
    res["ztStatus"] = zt_info if rc == 0 else "error"

    rc, zt_nets, _ = run_cmd(["zerotier-cli", "listnetworks", "-j"])
    if rc == 0:
        try:
            nets = json.loads(zt_nets)
            res["ztNetworks"] = [
                {
                    "id": n.get("id"),
                    "status": n.get("status"),
                    "dev": n.get("portDeviceName"),
                    "ips": n.get("assignedAddresses", []),
                }
                for n in nets
            ]
        except Exception:
            pass

    rc, zt_peers, _ = run_cmd(["zerotier-cli", "listpeers", "-j"])
    if rc == 0:
        try:
            peers = json.loads(zt_peers)
            direct_leaves = sum(
                1 for p in peers if p.get("role") == "LEAF" and any(pa.get("active") for pa in p.get("paths", []))
            )
            vps_peer = next((p for p in peers if p.get("address") == "8f148539ef"), None)
            ctrl_peer = next((p for p in peers if p.get("address") == "65228d8d6d"), None)
            res["ztDirectLeaves"] = direct_leaves
            res["ztVpsLatencyMs"] = vps_peer.get("latency") if vps_peer else -1
            res["ztCtrlLatencyMs"] = ctrl_peer.get("latency") if ctrl_peer else -1
        except Exception:
            pass
    return res


def is_ntp_synced():
    rc, out, _ = run_cmd(["timedatectl", "show", "-p", "NTPSynchronized", "--value"])
    return rc == 0 and out.strip().lower() == "yes"


def do_boot():
    os.makedirs(STATE_DIR, exist_ok=True)
    ntp_synced = is_ntp_synced()
    boot_id = read_text("/proc/sys/kernel/random/boot_id", "unknown")
    uptime_raw = read_text("/proc/uptime", "0 0").split()[0]
    wd_bootstatus = read_text("/sys/class/watchdog/watchdog0/bootstatus", "unknown")

    prev_state = None
    prev_hb = None
    try:
        prev_state = json.loads(read_text(STATE_FILE) or "null")
    except Exception:
        pass
    try:
        prev_hb = json.loads(read_text(HEARTBEAT_FILE) or "null")
    except Exception:
        pass

    vc = get_vcgencmd_basics()
    pmic = get_pmic_metrics()
    hw = get_hwmon_metrics()

    # Check early dmesg for ext4 orphan cleanup, fsck, undervoltage, oom, panic, etc.
    rc, dmesg_out, _ = run_cmd(["dmesg", "-T"])
    dmesg_flags = []
    if rc == 0:
        for line in dmesg_out.splitlines():
            low = line.lower()
            if any(
                tok in low
                for tok in (
                    "orphan cleanup",
                    "recovery complete",
                    "under-voltage",
                    "voltage normalised",
                    "over-temperature",
                    "out of memory",
                    "killed process",
                    "panic",
                    "watchdog: watchdog0",
                    "i/o error",
                )
            ):
                dmesg_flags.append(line.strip())

    clean_prev = bool(prev_state and prev_state.get("cleanShutdown") is True)
    prev_boot_id = (prev_state or {}).get("bootId") or (prev_hb or {}).get("bootId")

    summary = {
        "event": "BOOT",
        "bootId": boot_id,
        "uptimeSec": float(uptime_raw),
        "ntpSynced": ntp_synced,
        "rsts": vc.get("rsts"),
        "watchdogBootstatus": wd_bootstatus,
        "throttled": vc.get("throttled"),
        "throttledFlags": vc.get("throttledFlags"),
        "ext5v": pmic.get("EXT5V_V"),
        "vddCoreV": pmic.get("VDD_CORE_V"),
        "tempC": vc.get("tempC") or hw.get("cpuThermalC"),
        "previousBootId": prev_boot_id,
        "previousCleanShutdown": clean_prev if prev_state is not None else None,
        "previousShutdownUtc": (prev_state or {}).get("shutdownUtc"),
        "previousLastHeartbeatUtc": (prev_hb or {}).get("utc"),
        "previousLastHeartbeatMetrics": (prev_hb or {}).get("metrics"),
        "dmesgNotable": dmesg_flags[:20],
    }

    if prev_state is not None and not clean_prev:
        append_log_line(
            INTERRUPTION_LOG,
            "rpi-interruption",
            f"UNCLEAN_REBOOT_DETECTED prev_boot={prev_boot_id} prev_last_alive={(prev_hb or {}).get('utc')} "
            f"rsts={vc.get('rsts')} wd_bootstatus={wd_bootstatus} "
            f"prev_metrics={json.dumps((prev_hb or {}).get('metrics'))} dmesg_notable={json.dumps(dmesg_flags[:10])}",
        )

    append_log_line(INTERRUPTION_LOG, "rpi-boot", json.dumps(summary, sort_keys=True))

    # Mark current boot as active (cleanShutdown=False until ExecStop --shutdown runs)
    atomic_write_json(
        STATE_FILE,
        {
            "bootId": boot_id,
            "bootUtc": utc_iso(),
            "ntpSyncedAtBoot": ntp_synced,
            "cleanShutdown": False,
            "shutdownUtc": None,
        },
    )


def do_shutdown():
    boot_id = read_text("/proc/sys/kernel/random/boot_id", "unknown")
    now_utc = utc_iso()
    vc = get_vcgencmd_basics()
    pmic = get_pmic_metrics()
    append_log_line(
        INTERRUPTION_LOG,
        "rpi-shutdown",
        json.dumps(
            {
                "event": "CLEAN_SHUTDOWN",
                "bootId": boot_id,
                "utc": now_utc,
                "throttled": vc.get("throttled"),
                "ext5v": pmic.get("EXT5V_V"),
                "tempC": vc.get("tempC"),
            },
            sort_keys=True,
        ),
    )
    atomic_write_json(
        STATE_FILE,
        {
            "bootId": boot_id,
            "cleanShutdown": True,
            "shutdownUtc": now_utc,
        },
    )
    run_cmd(["journalctl", "--sync"], timeout=3.0)


def build_snapshot(check_gw_ping=True):
    vc = get_vcgencmd_basics()
    pmic = get_pmic_metrics()
    hw = get_hwmon_metrics()
    mem = get_mem_and_load()
    net = get_network_metrics(check_gw_ping=check_gw_ping)
    ntp = is_ntp_synced()

    return {
        "ntpSynced": ntp,
        "throttled": vc.get("throttled"),
        "throttledFlags": vc.get("throttledFlags", []),
        "rpiVoltAlarm": hw.get("rpiVoltAlarm"),
        "ext5v": pmic.get("EXT5V_V"),
        "vddCoreV": pmic.get("VDD_CORE_V"),
        "vddCoreA": pmic.get("VDD_CORE_A"),
        "tempC": vc.get("tempC") or hw.get("cpuThermalC"),
        "fanRpm": hw.get("fanRpm"),
        "memAvailMB": mem.get("MemAvailableMB"),
        "swapUsedMB": round(mem.get("SwapTotalMB", 0) - mem.get("SwapFreeMB", 0), 1)
        if "SwapTotalMB" in mem and "SwapFreeMB" in mem
        else None,
        "load1m": mem.get("load1m"),
        "rootFreeGB": mem.get("rootFreeGB"),
        "eth0": net.get("eth0"),
        "eth0Carrier": net.get("eth0Carrier"),
        "eth0Speed": net.get("eth0Speed"),
        "gwIp": net.get("gwIp"),
        "gwReachable": net.get("gwReachable"),
        "gwRttMs": net.get("gwRttMs"),
        "ztStatus": net.get("ztStatus"),
        "ztDirectLeaves": net.get("ztDirectLeaves"),
        "ztVpsLatencyMs": net.get("ztVpsLatencyMs"),
        "ztCtrlLatencyMs": net.get("ztCtrlLatencyMs"),
    }


def detect_anomalies(snap):
    issues = []
    if snap.get("throttled") and snap["throttled"] != "0x0":
        issues.append(f"throttled={snap['throttled']}({','.join(snap.get('throttledFlags') or [])})")
    if snap.get("rpiVoltAlarm"):
        issues.append("rpi_volt_alarm=1")
    if snap.get("ext5v") is not None and snap["ext5v"] < 4.85:
        issues.append(f"low_ext5v={snap['ext5v']}V")
    if snap.get("tempC") is not None and snap["tempC"] >= 75.0:
        issues.append(f"high_temp={snap['tempC']}C")
    if snap.get("eth0") != "up" or snap.get("eth0Carrier") != "1":
        issues.append(f"eth0_down(state={snap.get('eth0')},carrier={snap.get('eth0Carrier')})")
    if snap.get("gwReachable") is False:
        issues.append(f"gw_unreachable({snap.get('gwIp')})")
    if "ONLINE" not in str(snap.get("ztStatus", "")):
        issues.append(f"zerotier_not_online({snap.get('ztStatus')})")
    if snap.get("ztVpsLatencyMs", -1) == -1 and snap.get("ztCtrlLatencyMs", -1) == -1:
        issues.append("zerotier_peers_unreachable")
    if snap.get("memAvailMB") is not None and snap["memAvailMB"] < 300:
        issues.append(f"low_mem={snap['memAvailMB']}MB")
    return issues


def do_daemon():
    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    boot_id = read_text("/proc/sys/kernel/random/boot_id", "unknown")
    last_issues_key = None
    last_ntp = None
    last_wall = time.time()
    last_summary_at = 0.0
    tick = 0

    append_log_line(HEALTH_LOG, "rpi-health", f"MONITOR_STARTED boot={boot_id}")

    while not SHUTDOWN_REQUESTED:
        now = time.time()
        # Detect large wall-clock steps (e.g. NTP sync jumping unsynced RTC)
        if abs(now - last_wall) > 60 and tick > 0:
            append_log_line(
                INTERRUPTION_LOG,
                "rpi-health",
                f"CLOCK_JUMP_DETECTED prev_wall={utc_iso(last_wall)} new_wall={utc_iso(now)} delta_s={round(now - last_wall, 1)}",
            )
        last_wall = now

        snap = build_snapshot(check_gw_ping=True)
        issues = detect_anomalies(snap)
        issues_key = "|".join(issues)

        if last_ntp is False and snap.get("ntpSynced") is True:
            append_log_line(INTERRUPTION_LOG, "rpi-health", f"NTP_SYNCHRONIZED utc={utc_iso(now)}")
        last_ntp = snap.get("ntpSynced")

        # Update atomic fsynced heartbeat every tick (20s) for <20s outage timestamp precision
        atomic_write_json(
            HEARTBEAT_FILE,
            {
                "bootId": boot_id,
                "utc": utc_iso(now),
                "epoch": round(now, 1),
                "issues": issues,
                "metrics": snap,
            },
        )

        # Log immediately whenever anomaly state changes
        if issues_key != last_issues_key:
            if issues:
                append_log_line(
                    INTERRUPTION_LOG,
                    "rpi-health-alert",
                    f"ANOMALY_ACTIVE issues={issues} metrics={json.dumps(snap, sort_keys=True)}",
                )
                append_log_line(HEALTH_LOG, "rpi-health-alert", f"ANOMALY {issues} | ext5v={snap.get('ext5v')}V temp={snap.get('tempC')}C throttled={snap.get('throttled')} eth0={snap.get('eth0')} ztVpsLat={snap.get('ztVpsLatencyMs')}")
            elif last_issues_key:
                append_log_line(
                    INTERRUPTION_LOG,
                    "rpi-health-alert",
                    f"ANOMALY_CLEARED metrics={json.dumps(snap, sort_keys=True)}",
                )
                append_log_line(HEALTH_LOG, "rpi-health-alert", f"CLEARED | ext5v={snap.get('ext5v')}V temp={snap.get('tempC')}C eth0={snap.get('eth0')} ztVpsLat={snap.get('ztVpsLatencyMs')}")
            last_issues_key = issues_key

        # Write periodic concise baseline summary every 5 minutes (low SD wear, clear trend history)
        if now - last_summary_at >= 300:
            append_log_line(
                HEALTH_LOG,
                "rpi-health",
                f"OK ext5v={snap.get('ext5v')}V vddCore={snap.get('vddCoreV')}V temp={snap.get('tempC')}C "
                f"fan={snap.get('fanRpm')}rpm throttled={snap.get('throttled')} load={snap.get('load1m')} "
                f"memAvail={snap.get('memAvailMB')}MB eth0={snap.get('eth0')}({snap.get('eth0Speed')}M) "
                f"gwOk={snap.get('gwReachable')} ztCtrlMs={snap.get('ztCtrlLatencyMs')} ztVpsMs={snap.get('ztVpsLatencyMs')}",
            )
            last_summary_at = now

        tick += 1
        for _ in range(20):
            if SHUTDOWN_REQUESTED:
                break
            time.sleep(1.0)

    append_log_line(HEALTH_LOG, "rpi-health", f"MONITOR_STOPPING boot={boot_id}")


def main():
    parser = argparse.ArgumentParser()
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--boot", action="store_true")
    group.add_argument("--shutdown", action="store_true")
    group.add_argument("--daemon", action="store_true")
    group.add_argument("--once", action="store_true")
    args = parser.parse_args()

    if args.boot:
        do_boot()
    elif args.shutdown:
        do_shutdown()
    elif args.daemon:
        do_daemon()
    elif args.once:
        snap = build_snapshot(check_gw_ping=True)
        print(json.dumps({"utc": utc_iso(), "issues": detect_anomalies(snap), "metrics": snap}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
