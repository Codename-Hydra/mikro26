#!/usr/bin/env python3
"""GPIO PIR motion event monitor with persistent history log and tmpfs state."""

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
import signal
import sys
import time

import gpiod
from gpiod.line import Bias, Direction, Edge, Value

DEFAULT_CHIP = "/dev/gpiochip0"
DEFAULT_GPIO = 17
DEFAULT_STATE = "/var/lib/rpi-monitor/pir-state.json"
DEFAULT_RUNTIME = "/run/rpi-stream/pir.json"
DEFAULT_LOG = "/var/log/rpi-pir-events.log"
STOP = False


def _handle_signal(_signum, _frame):
    global STOP
    STOP = True


def format_timestamps(epoch_ts):
    utc_dt = datetime.fromtimestamp(epoch_ts, tz=timezone.utc)
    local_dt = utc_dt.astimezone()
    return local_dt.strftime("%Y-%m-%d %H:%M:%S %Z"), local_dt.isoformat(), utc_dt.isoformat()


def atomic_write_json(path, payload, fsync=False):
    parent = os.path.dirname(path)
    os.makedirs(parent, mode=0o755, exist_ok=True)
    tmp_path = f"{path}.tmp.{os.getpid()}"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, sort_keys=True)
        fh.write("\n")
        if fsync:
            fh.flush()
            os.fsync(fh.fileno())
    os.chmod(tmp_path, 0o644)
    os.replace(tmp_path, path)


def append_event_log(log_path, epoch_ts, kind, gpio, count, extra=""):
    parent = os.path.dirname(log_path)
    os.makedirs(parent, mode=0o755, exist_ok=True)
    local_str, _local_iso, utc_iso = format_timestamps(epoch_ts)
    line = f"{local_str} ({utc_iso}) [PIR] {kind} gpio={gpio} count={count}"
    if extra:
        line = f"{line} {extra}"
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(line + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    print(line, flush=True)


def load_state(state_path, gpio):
    default = {
        "gpio": gpio,
        "last_event_ts": None,
        "last_event_iso": None,
        "last_motion_start_ts": None,
        "total_events": 0,
        "active": False,
    }
    try:
        with open(state_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            default.update(data)
            default["gpio"] = gpio
            default["active"] = False
    except (OSError, ValueError):
        pass
    return default


def sync_outputs(state, state_path, runtime_path, persist=False):
    atomic_write_json(runtime_path, state, fsync=False)
    if persist:
        atomic_write_json(state_path, state, fsync=True)


def record_motion_start(state, gpio, now, log_path, state_path, runtime_path, startup=False):
    _, local_iso, _ = format_timestamps(now)
    state["total_events"] = int(state.get("total_events", 0)) + 1
    state["last_motion_start_ts"] = now
    state["last_event_ts"] = now
    state["last_event_iso"] = local_iso
    state["active"] = True
    extra = "at_startup=true" if startup else ""
    append_event_log(log_path, now, "motion_start", gpio, state["total_events"], extra)
    sync_outputs(state, state_path, runtime_path, persist=True)


def record_motion_end(state, gpio, now, log_path, state_path, runtime_path):
    _, local_iso, _ = format_timestamps(now)
    start_ts = state.get("last_motion_start_ts")
    duration_s = round(max(0.0, now - float(start_ts)), 2) if start_ts is not None else 0.0
    state["last_event_ts"] = now
    state["last_event_iso"] = local_iso
    state["active"] = False
    append_event_log(
        log_path,
        now,
        "motion_end",
        gpio,
        state["total_events"],
        f"duration_s={duration_s:.2f}",
    )
    sync_outputs(state, state_path, runtime_path, persist=True)


def main():
    parser = argparse.ArgumentParser(description="Monitor Raspberry Pi PIR sensor GPIO and store motion events.")
    parser.add_argument("--chip", default=DEFAULT_CHIP, help="GPIO chip device path")
    parser.add_argument("--gpio", type=int, default=DEFAULT_GPIO, help="BCM GPIO line number")
    parser.add_argument("--state", default=DEFAULT_STATE, help="Persistent JSON state path")
    parser.add_argument("--runtime", default=DEFAULT_RUNTIME, help="tmpfs JSON state path")
    parser.add_argument("--log", default=DEFAULT_LOG, help="Persistent PIR event log path")
    parser.add_argument("--debounce-ms", type=int, default=50, help="Kernel edge debounce in milliseconds")
    parser.add_argument("--cooldown-ms", type=int, default=250, help="Minimum interval between rising edges")
    args = parser.parse_args()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    state = load_state(args.state, args.gpio)
    settings = gpiod.LineSettings(
        direction=Direction.INPUT,
        edge_detection=Edge.BOTH,
        bias=Bias.PULL_DOWN,
        debounce_period=timedelta(milliseconds=max(0, args.debounce_ms)),
    )

    last_rise_mono = -10.0
    cooldown_sec = max(0.0, args.cooldown_ms / 1000.0)

    with gpiod.request_lines(args.chip, consumer="rpi-pir-monitor", config={args.gpio: settings}) as req:
        now = time.time()
        initial = req.get_value(args.gpio)
        if initial == Value.ACTIVE:
            last_rise_mono = time.monotonic()
            record_motion_start(state, args.gpio, now, args.log, args.state, args.runtime, startup=True)
        else:
            sync_outputs(state, args.state, args.runtime, persist=False)
            print(f"[PIR] monitoring started chip={args.chip} gpio={args.gpio} state=idle", flush=True)

        while not STOP:
            if not req.wait_edge_events(timeout=timedelta(seconds=1.0)):
                continue
            for ev in req.read_edge_events():
                ev_now = time.time()
                mono_now = time.monotonic()
                if ev.event_type == gpiod.EdgeEvent.Type.RISING_EDGE:
                    if not state["active"] and (mono_now - last_rise_mono) >= cooldown_sec:
                        last_rise_mono = mono_now
                        record_motion_start(state, args.gpio, ev_now, args.log, args.state, args.runtime)
                elif ev.event_type == gpiod.EdgeEvent.Type.FALLING_EDGE:
                    if state["active"]:
                        record_motion_end(state, args.gpio, ev_now, args.log, args.state, args.runtime)

    return 0


if __name__ == "__main__":
    sys.exit(main())
