#!/usr/bin/env python3
"""Authenticated ZeroTier-only HTTP servo controller for BCM GPIO18 (Pi 5 pwm-pio)."""

import argparse
from datetime import datetime, timezone
import glob
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import signal
import subprocess
import sys
import threading
import time

DEFAULT_GPIO = 18
DEFAULT_PORT = 8765
TOKEN_PATH = "/etc/rpi-servo/token"
STATE_PATH = "/var/lib/rpi-monitor/servo-state.json"
PERIOD_NS = 20_000_000  # 50 Hz
MIN_US = 500
MAX_US = 2500
DEFAULT_STEP = 15
HOLD_SECONDS = 0.75
PATROL_SPEED_DPS = 20
PATROL_TICK_SEC = 0.05  # 1 degree per 50 ms = 20 deg/s
PATROL_PAUSE_ANGLES = (0, 30, 60, 90, 120, 150, 180)
PATROL_PAUSE_SET = frozenset(PATROL_PAUSE_ANGLES)
PATROL_PAUSE_SEC = 1.0


class PatrolActiveError(RuntimeError):
    pass


def _write_sysfs(path, value):
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(str(value))


def find_pwm_pio_chip(gpio):
    tag = f"pwm_pio@{gpio:x}"
    for chip in sorted(glob.glob("/sys/class/pwm/pwmchip*")):
        if tag in os.path.realpath(chip):
            return chip
    return None


def ensure_pwm_channel(gpio):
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


def angle_to_ns(angle_deg):
    clamped = max(0, min(180, int(round(angle_deg))))
    us = MIN_US + (clamped / 180.0) * (MAX_US - MIN_US)
    return int(round(us * 1000.0))


class ServoController:
    def __init__(self, gpio, state_path):
        self.gpio = gpio
        self.state_path = state_path
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.release_timer = None
        self._stop_all = False
        self.pwm0 = ensure_pwm_channel(gpio)
        self.enable_path = os.path.join(self.pwm0, "enable")
        self.period_path = os.path.join(self.pwm0, "period")
        self.duty_path = os.path.join(self.pwm0, "duty_cycle")
        self.pwm_enabled = False
        self.angle, self.patrol = self._load_state()
        self.target_angle = self.angle
        self.moving = False
        self.patrol_dir = -1 if self.angle >= 180 else 1
        self._next_tick = time.monotonic() + PATROL_TICK_SEC
        self.updated_at = datetime.now(timezone.utc).isoformat()
        _write_sysfs(self.enable_path, 0)
        _write_sysfs(self.duty_path, 0)
        _write_sysfs(self.period_path, PERIOD_NS)
        if self.patrol:
            with self.cond:
                self._start_patrol_locked()
        self._worker = threading.Thread(target=self._motion_loop, name="servo-motion", daemon=True)
        self._worker.start()

    def _load_state(self):
        try:
            with open(self.state_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            angle = max(0, min(180, int(data.get("angle", 90))))
            patrol = bool(data.get("patrol", False))
            return angle, patrol
        except Exception:
            return 90, False

    def _save_state(self):
        os.makedirs(os.path.dirname(self.state_path), mode=0o755, exist_ok=True)
        tmp = f"{self.state_path}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "angle": self.angle,
                    "targetAngle": self.target_angle,
                    "patrol": self.patrol,
                    "gpio": self.gpio,
                    "updatedAt": self.updated_at,
                },
                fh,
            )
            fh.write("\n")
        os.replace(tmp, self.state_path)

    def _cancel_release_locked(self):
        if self.release_timer is not None:
            self.release_timer.cancel()
            self.release_timer = None

    def _schedule_release_locked(self):
        self._cancel_release_locked()
        self.release_timer = threading.Timer(HOLD_SECONDS, self._release_pwm)
        self.release_timer.daemon = True
        self.release_timer.start()

    def _release_pwm(self):
        with self.cond:
            if self.patrol or self.moving:
                self.release_timer = None
                return
            try:
                _write_sysfs(self.enable_path, 0)
            except OSError:
                pass
            self.pwm_enabled = False
            self.release_timer = None

    def _enable_pwm_locked(self, angle_deg):
        duty_ns = angle_to_ns(angle_deg)
        _write_sysfs(self.duty_path, duty_ns)
        if not self.pwm_enabled:
            _write_sysfs(self.enable_path, 1)
            self.pwm_enabled = True
        return duty_ns

    def _motion_loop(self):
        last_save = time.monotonic()
        with self.cond:
            while not self._stop_all:
                if not self.patrol and (not self.moving or self.angle == self.target_angle):
                    self.moving = False
                    self.cond.wait()
                    continue

                now_mono = time.monotonic()
                rem = self._next_tick - now_mono
                if rem > 0:
                    self.cond.wait(timeout=rem)
                    continue

                if self.patrol:
                    nxt = self.angle + self.patrol_dir
                    if nxt >= 180:
                        nxt = 180
                        self.patrol_dir = -1
                    elif nxt <= 0:
                        nxt = 0
                        self.patrol_dir = 1

                    self._enable_pwm_locked(nxt)
                    self.angle = nxt
                    self.target_angle = nxt
                    self.updated_at = datetime.now(timezone.utc).isoformat()

                    now_step = time.monotonic()
                    if nxt in PATROL_PAUSE_SET:
                        self._next_tick = now_step + PATROL_PAUSE_SEC
                        self._save_state()
                        last_save = now_step
                    else:
                        self._next_tick += PATROL_TICK_SEC
                        if self._next_tick < now_step - 0.2:
                            self._next_tick = now_step + PATROL_TICK_SEC
                        if (now_step - last_save) >= 2.0:
                            self._save_state()
                            last_save = now_step
                elif self.moving:
                    delta = 1 if self.target_angle > self.angle else -1
                    nxt = self.angle + delta
                    self._enable_pwm_locked(nxt)
                    self.angle = nxt
                    self.updated_at = datetime.now(timezone.utc).isoformat()

                    now_step = time.monotonic()
                    if self.angle == self.target_angle:
                        self.moving = False
                        self._save_state()
                        last_save = now_step
                        self._schedule_release_locked()
                    else:
                        self._next_tick += PATROL_TICK_SEC
                        if self._next_tick < now_step - 0.2:
                            self._next_tick = now_step + PATROL_TICK_SEC
                        if (now_step - last_save) >= 2.0:
                            self._save_state()
                            last_save = now_step

    def _start_patrol_locked(self):
        self._cancel_release_locked()
        self.moving = False
        self.target_angle = self.angle
        self._enable_pwm_locked(self.angle)
        self.patrol = True
        if self.angle >= 180:
            self.patrol_dir = -1
        elif self.angle <= 0:
            self.patrol_dir = 1
        self._next_tick = time.monotonic() + PATROL_TICK_SEC
        self.cond.notify_all()

    def status(self):
        with self.cond:
            return {
                "angle": self.angle,
                "targetAngle": self.target_angle,
                "moving": self.moving,
                "minAngle": 0,
                "maxAngle": 180,
                "defaultStep": DEFAULT_STEP,
                "gpio": self.gpio,
                "pwmEnabled": self.pwm_enabled,
                "patrol": self.patrol,
                "patrolSpeedDps": PATROL_SPEED_DPS,
                "patrolPauseSec": PATROL_PAUSE_SEC,
                "patrolPauseAngles": list(PATROL_PAUSE_ANGLES),
                "updatedAt": self.updated_at,
            }

    def move(self, action, step=None, target_angle=None):
        with self.cond:
            if action == "patrol_on":
                self._start_patrol_locked()
                self.updated_at = datetime.now(timezone.utc).isoformat()
                self._save_state()
                return {
                    "ok": True,
                    "action": action,
                    "angle": self.angle,
                    "targetAngle": self.target_angle,
                    "moving": False,
                    "dutyNs": angle_to_ns(self.angle),
                    "gpio": self.gpio,
                    "patrol": True,
                    "patrolSpeedDps": PATROL_SPEED_DPS,
                    "patrolPauseSec": PATROL_PAUSE_SEC,
                    "patrolPauseAngles": list(PATROL_PAUSE_ANGLES),
                    "updatedAt": self.updated_at,
                }

            if action == "patrol_off":
                self.patrol = False
                self.moving = False
                self.target_angle = self.angle
                self.updated_at = datetime.now(timezone.utc).isoformat()
                self._save_state()
                self._schedule_release_locked()
                self.cond.notify_all()
                return {
                    "ok": True,
                    "action": action,
                    "angle": self.angle,
                    "targetAngle": self.target_angle,
                    "moving": False,
                    "dutyNs": angle_to_ns(self.angle),
                    "gpio": self.gpio,
                    "patrol": False,
                    "patrolSpeedDps": PATROL_SPEED_DPS,
                    "patrolPauseSec": PATROL_PAUSE_SEC,
                    "patrolPauseAngles": list(PATROL_PAUSE_ANGLES),
                    "updatedAt": self.updated_at,
                }

            if self.patrol:
                raise PatrolActiveError("Disable patrol mode before using manual servo controls.")

            base_angle = self.target_angle if self.moving else self.angle
            s = max(1, min(90, int(step if step is not None else DEFAULT_STEP)))
            if action == "left":
                new_target = min(180, base_angle + s)
            elif action == "right":
                new_target = max(0, base_angle - s)
            elif action == "center":
                new_target = 90
            elif action == "set":
                if target_angle is None:
                    raise ValueError("angle is required for action=set")
                new_target = max(0, min(180, int(target_angle)))
            else:
                raise ValueError(f"Invalid action: {action}")

            self._cancel_release_locked()
            duty_ns = self._enable_pwm_locked(self.angle)
            self.target_angle = new_target

            if self.target_angle == self.angle:
                self.moving = False
                self._schedule_release_locked()
            else:
                if not self.moving:
                    self._next_tick = time.monotonic() + PATROL_TICK_SEC
                self.moving = True

            self.updated_at = datetime.now(timezone.utc).isoformat()
            self._save_state()
            self.cond.notify_all()

            return {
                "ok": True,
                "action": action,
                "angle": self.angle,
                "targetAngle": self.target_angle,
                "moving": self.moving,
                "dutyNs": duty_ns,
                "gpio": self.gpio,
                "patrol": False,
                "patrolSpeedDps": PATROL_SPEED_DPS,
                "patrolPauseSec": PATROL_PAUSE_SEC,
                "patrolPauseAngles": list(PATROL_PAUSE_ANGLES),
                "updatedAt": self.updated_at,
            }

    def shutdown(self):
        with self.cond:
            self._stop_all = True
            self.patrol = False
            self.moving = False
            self._cancel_release_locked()
            try:
                _write_sysfs(self.enable_path, 0)
            except OSError:
                pass
            self.cond.notify_all()
        if hasattr(self, "_worker") and self._worker.is_alive():
            self._worker.join(timeout=0.5)


def make_handler(controller, token):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            print(f"[servo-api] {self.address_string()} - {fmt % args}", flush=True)

        def _check_access(self):
            ip = self.client_address[0]
            if not (ip == "127.0.0.1" or ip.startswith("192.168.194.")):
                self._send_json(403, {"error": "Forbidden network"})
                return False
            auth = self.headers.get("Authorization", "")
            expected = f"Bearer {token}"
            if not hmac.compare_digest(auth, expected):
                self._send_json(401, {"error": "Unauthorized"})
                return False
            return True

        def _send_json(self, code, payload):
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if not self._check_access():
                return
            if self.path == "/status":
                self._send_json(200, controller.status())
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self):
            if not self._check_access():
                return
            if self.path != "/move":
                self._send_json(404, {"error": "Not found"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0 or length > 4096:
                    raise ValueError("Invalid body length")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                res = controller.move(
                    action=body.get("action"),
                    step=body.get("step"),
                    target_angle=body.get("angle"),
                )
                self._send_json(200, res)
            except PatrolActiveError as exc:
                self._send_json(409, {"error": str(exc)})
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})

    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--gpio", type=int, default=DEFAULT_GPIO)
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--token-file", default=TOKEN_PATH)
    parser.add_argument("--state-file", default=STATE_PATH)
    args = parser.parse_args()

    with open(args.token_file, "r", encoding="utf-8") as fh:
        token = fh.read().strip()
    if len(token) < 32:
        raise RuntimeError("Servo API token must be at least 32 characters")

    controller = ServoController(args.gpio, args.state_file)
    server = ThreadingHTTPServer(("0.0.0.0", args.port), make_handler(controller, token))

    def _stop(_signum, _frame):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    signal.signal(signal.SIGINT, _stop)

    print(f"[servo-api] listening on 0.0.0.0:{args.port} gpio={args.gpio} angle={controller.angle}", flush=True)
    try:
        server.serve_forever()
    finally:
        controller.shutdown()
        server.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
