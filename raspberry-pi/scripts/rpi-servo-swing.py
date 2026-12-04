#!/usr/bin/env python3
"""Drive a 3-pin hobby servo via Pi 5 PIO hardware PWM (pwm-pio) in a repeating sweep."""

import argparse
import glob
import os
import signal
import subprocess
import sys
import time

DEFAULT_GPIO = 18
DEFAULT_ANGLES = (0, 30, 60, 90, 120, 180)
PERIOD_NS = 20_000_000  # 50 Hz
STOP = False


def _handle_signal(_signum, _frame):
    global STOP
    STOP = True


def _write_sysfs(path, value):
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(str(value))


def find_pwm_pio_chip(gpio):
    """Find the sysfs /sys/class/pwm/pwmchipN path backed by pwm_pio@<hex_gpio>."""
    tag = f"pwm_pio@{gpio:x}"
    for chip in sorted(glob.glob("/sys/class/pwm/pwmchip*")):
        resolved = os.path.realpath(chip)
        if tag in resolved:
            return chip
    return None


def ensure_pwm_channel(gpio):
    """Ensure pwm-pio overlay for gpio is loaded and pwm0 is exported."""
    chip = find_pwm_pio_chip(gpio)
    if chip is None:
        subprocess.run(["dtoverlay", "pwm-pio", f"gpio={gpio}"], check=True)
        deadline = time.monotonic() + 3.0
        while chip is None and time.monotonic() < deadline:
            time.sleep(0.1)
            chip = find_pwm_pio_chip(gpio)
    if chip is None:
        raise RuntimeError(f"pwm_pio sysfs device not found for GPIO{gpio}")

    pwm0 = os.path.join(chip, "pwm0")
    if not os.path.isdir(pwm0):
        _write_sysfs(os.path.join(chip, "export"), "0")
        deadline = time.monotonic() + 2.0
        while not os.path.exists(os.path.join(pwm0, "enable")) and time.monotonic() < deadline:
            time.sleep(0.05)

    if not os.path.exists(os.path.join(pwm0, "enable")):
        raise RuntimeError(f"pwm0 sysfs interface did not appear under {chip}")
    return pwm0


def angle_to_ns(angle_deg, min_us, max_us):
    clamped = max(0.0, min(180.0, float(angle_deg)))
    us = min_us + (clamped / 180.0) * (max_us - min_us)
    return int(round(us * 1000.0))


def sleep_interruptible(seconds):
    deadline = time.monotonic() + max(0.0, seconds)
    while not STOP and time.monotonic() < deadline:
        time.sleep(min(0.1, max(0.01, deadline - time.monotonic())))


def main():
    parser = argparse.ArgumentParser(description="Swing a servo across 0, 30, 60, 90, 120, 180 and back to 0.")
    parser.add_argument("--gpio", type=int, default=DEFAULT_GPIO, help="BCM GPIO pin (default: 18)")
    parser.add_argument("--dwell", type=float, default=1.2, help="Seconds to hold each angle (default: 1.2)")
    parser.add_argument("--min-us", type=int, default=500, help="Pulse width at 0 deg in us (default: 500)")
    parser.add_argument("--max-us", type=int, default=2500, help="Pulse width at 180 deg in us (default: 2500)")
    parser.add_argument("--cycles", type=int, default=0, help="Number of cycles (0 = repeat forever)")
    args = parser.parse_args()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    pwm0 = ensure_pwm_channel(args.gpio)
    enable_path = os.path.join(pwm0, "enable")
    period_path = os.path.join(pwm0, "period")
    duty_path = os.path.join(pwm0, "duty_cycle")

    _write_sysfs(enable_path, 0)
    _write_sysfs(duty_path, 0)
    _write_sysfs(period_path, PERIOD_NS)

    cycle = 0
    try:
        first_ns = angle_to_ns(DEFAULT_ANGLES[0], args.min_us, args.max_us)
        _write_sysfs(duty_path, first_ns)
        _write_sysfs(enable_path, 1)

        while not STOP:
            cycle += 1
            for angle in DEFAULT_ANGLES:
                if STOP:
                    break
                duty_ns = angle_to_ns(angle, args.min_us, args.max_us)
                _write_sysfs(duty_path, duty_ns)
                print(f"[servo] cycle={cycle} angle={angle}deg duty={duty_ns}ns", flush=True)
                sleep_interruptible(args.dwell)
            if args.cycles > 0 and cycle >= args.cycles:
                break
    finally:
        try:
            _write_sysfs(enable_path, 0)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
