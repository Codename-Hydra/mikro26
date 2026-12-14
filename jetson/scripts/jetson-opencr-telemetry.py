#!/usr/bin/env python3
"""OpenCR 1.0 USB CDC serial telemetry collector + HTTP servo controller on Jetson Orin.

Holds the single OpenCR Virtual COM Port (/dev/ttyACM0) read-write at 115200 8N1 so
inbound sensor telemetry (env/pir) streams to mnm.gabrielseto.dev while outbound servo
commands (SERVO:SET:<deg> / SERVO:OFF) control the 3-pin mini servo on OpenCR Pin 9
over the exact same USB connection.
"""

from collections import deque
from datetime import datetime, timezone
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import select
import signal
import sys
import termios
import threading
import time
import urllib.error
import urllib.request

PREFERRED_DEV = os.environ.get(
    "OPENCR_DEVICE",
    "/dev/serial/by-id/usb-ROBOTIS_OpenCR_Virtual_ComPort_in_FS_Mode_FFFFFFFEFFFF-if00",
)
FALLBACK_DEV = "/dev/ttyACM0"
INGEST_URL = os.environ.get(
    "TELEMETRY_INGEST_URL",
    "https://mnm.gabrielseto.dev/api/telemetry/ingest",
)
INGEST_TOKEN = os.environ.get("TELEMETRY_INGEST_TOKEN", "").strip()
SOURCE_NAME = os.environ.get("TELEMETRY_SOURCE", "opencr").strip() or "opencr"
ENV_MIN_INTERVAL_SEC = float(os.environ.get("ENV_MIN_INTERVAL_SEC", "5"))
FLUSH_INTERVAL_SEC = float(os.environ.get("FLUSH_INTERVAL_SEC", "5"))
HTTP_TIMEOUT_SEC = float(os.environ.get("HTTP_TIMEOUT_SEC", "10"))
MAX_QUEUE_LEN = 2000
MAX_BATCH_SIZE = 100

SERVO_PIN = int(os.environ.get("OPENCR_SERVO_PIN", "9"))
SERVO_API_HOST = os.environ.get("SERVO_API_HOST", "0.0.0.0").strip() or "0.0.0.0"
SERVO_API_PORT = int(os.environ.get("SERVO_API_PORT", "8765"))
SERVO_API_TOKEN = (
    os.environ.get("SERVO_API_TOKEN", "").strip()
    or INGEST_TOKEN
)
SERVO_STATE_PATH = os.environ.get(
    "SERVO_STATE_PATH",
    os.path.expanduser("~/.local/state/opencr-servo-state.json"),
)

MIN_US = 500
MAX_US = 2500
DEFAULT_STEP = 15
HOLD_SECONDS = 0.75
PATROL_SPEED_DPS = 20
PATROL_TICK_SEC = 0.05  # 1 degree per 50 ms = 20 deg/s
PATROL_PAUSE_ANGLES = (0, 30, 60, 90, 120, 150, 180)
PATROL_PAUSE_SET = frozenset(PATROL_PAUSE_ANGLES)
PATROL_PAUSE_SEC = 1.0

running = True


class PatrolActiveError(RuntimeError):
    pass


class SerialUnavailableError(RuntimeError):
    pass


def _handle_sig(_signum: int, _frame: object) -> None:
    global running
    running = False


signal.signal(signal.SIGTERM, _handle_sig)
signal.signal(signal.SIGINT, _handle_sig)


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[{ts}] {msg}", flush=True)


def angle_to_ns(angle_deg: float) -> int:
    clamped = max(0, min(180, int(round(angle_deg))))
    us = MIN_US + (clamped / 180.0) * (MAX_US - MIN_US)
    return int(round(us * 1000.0))


def open_serial() -> tuple[int, str]:
    candidates = [PREFERRED_DEV]
    if PREFERRED_DEV != FALLBACK_DEV:
        candidates.append(FALLBACK_DEV)

    last_err: Exception | None = None
    for path in candidates:
        if not os.path.exists(path):
            continue
        try:
            fd = os.open(path, os.O_RDWR | os.O_NOCTTY | os.O_NONBLOCK)
            try:
                attrs = termios.tcgetattr(fd)
                attrs[0] = 0
                attrs[1] = 0
                attrs[2] = (
                    (
                        attrs[2]
                        & ~(
                            termios.CSIZE
                            | termios.PARENB
                            | termios.PARODD
                            | termios.CSTOPB
                            | termios.CRTSCTS
                            | termios.HUPCL
                        )
                    )
                    | termios.CS8
                    | termios.CLOCAL
                    | termios.CREAD
                )
                attrs[3] = 0
                attrs[4] = termios.B115200
                attrs[5] = termios.B115200
                attrs[6][termios.VMIN] = 0
                attrs[6][termios.VTIME] = 0
                termios.tcsetattr(fd, termios.TCSANOW, attrs)
                termios.tcflush(fd, termios.TCIFLUSH)
                return fd, os.path.realpath(path)
            except Exception:
                os.close(fd)
                raise
        except Exception as err:
            last_err = err

    if last_err is not None:
        raise last_err
    raise FileNotFoundError(
        f"OpenCR serial device not found ({PREFERRED_DEV} / {FALLBACK_DEV})"
    )


class SerialPortHolder:
    """Thread-safe holder around the single /dev/ttyACM0 descriptor."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._fd: int | None = None
        self.device_path: str | None = None

    def set_fd(self, fd: int | None, device_path: str | None = None) -> None:
        with self._lock:
            self._fd = fd
            self.device_path = device_path

    def is_connected(self) -> bool:
        with self._lock:
            return self._fd is not None

    def write_line(self, line: str) -> bool:
        payload = (line.rstrip("\r\n") + "\n").encode("ascii")
        with self._lock:
            fd = self._fd
            if fd is None:
                return False
            view = memoryview(payload)
            written = 0
            deadline = time.monotonic() + 0.1
            while written < len(payload):
                try:
                    n = os.write(fd, view[written:])
                    if n <= 0:
                        return False
                    written += n
                except BlockingIOError:
                    if time.monotonic() >= deadline:
                        return False
                    time.sleep(0.002)
                except OSError:
                    return False
            return True


class OpenCRServoController:
    """Smooth pan/patrol state machine forwarding PWM commands to OpenCR over USB CDC."""

    def __init__(
        self, serial_holder: SerialPortHolder, pin: int, state_path: str
    ) -> None:
        self.serial = serial_holder
        self.pin = pin
        self.state_path = state_path
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.release_timer: threading.Timer | None = None
        self._stop_all = False
        self.pwm_enabled = False
        self.angle, self.patrol = self._load_state()
        self.target_angle = self.angle
        self.moving = False
        self.patrol_paused = False
        self.last_motion_mono = 0.0
        self.patrol_dir = -1 if self.angle >= 180 else 1
        self._next_tick = time.monotonic() + PATROL_TICK_SEC
        self.updated_at = datetime.now(timezone.utc).isoformat()
        self.last_device_ack_at: str | None = None
        self.device_reported_angle: int | None = None
        if self.patrol:
            with self.cond:
                self._start_patrol_locked()
        self._worker = threading.Thread(
            target=self._motion_loop, name="opencr-servo-motion", daemon=True
        )
        self._worker.start()

    def _load_state(self) -> tuple[int, bool]:
        try:
            with open(self.state_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            angle = max(0, min(180, int(data.get("angle", 90))))
            patrol = bool(data.get("patrol", False))
            return angle, patrol
        except Exception:
            return 90, False

    def _save_state(self) -> None:
        parent = os.path.dirname(self.state_path)
        if parent:
            os.makedirs(parent, mode=0o755, exist_ok=True)
        tmp = f"{self.state_path}.tmp.{os.getpid()}"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "angle": self.angle,
                    "targetAngle": self.target_angle,
                    "patrol": self.patrol,
                    "pin": self.pin,
                    "gpio": self.pin,
                    "updatedAt": self.updated_at,
                },
                fh,
            )
            fh.write("\n")
        os.replace(tmp, self.state_path)

    def _cancel_release_locked(self) -> None:
        if self.release_timer is not None:
            self.release_timer.cancel()
            self.release_timer = None

    def _schedule_release_locked(self) -> None:
        self._cancel_release_locked()
        self.release_timer = threading.Timer(HOLD_SECONDS, self._release_pwm)
        self.release_timer.daemon = True
        self.release_timer.start()

    def _release_pwm(self) -> None:
        with self.cond:
            if self.patrol or self.moving:
                self.release_timer = None
                return
            self.serial.write_line("SERVO:OFF")
            self.pwm_enabled = False
            self.release_timer = None

    def _send_angle_locked(self, angle_deg: int) -> int:
        clamped = max(0, min(180, int(round(angle_deg))))
        self.serial.write_line(f"SERVO:SET:{clamped}")
        self.pwm_enabled = True
        return angle_to_ns(clamped)

    def on_serial_connected(self) -> None:
        with self.cond:
            if self.patrol or self.moving:
                self._send_angle_locked(self.angle)
            else:
                self.serial.write_line("SERVO:STATUS")

    def handle_serial_event(self, payload: dict) -> None:
        ev_type = payload.get("type")
        if ev_type == "boot":
            with self.cond:
                if self.patrol or self.moving or self.angle != 90:
                    self._send_angle_locked(self.angle)
                    if not self.patrol and not self.moving:
                        self._schedule_release_locked()
            return
        if ev_type == "servo":
            with self.cond:
                self.last_device_ack_at = datetime.now(timezone.utc).isoformat()
                ang = payload.get("angle")
                if isinstance(ang, int) and 0 <= ang <= 180:
                    self.device_reported_angle = ang

    def _motion_loop(self) -> None:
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

                    self._send_angle_locked(nxt)
                    self.angle = nxt
                    self.target_angle = nxt
                    self.updated_at = datetime.now(timezone.utc).isoformat()

                    now_step = time.monotonic()
                    self.last_motion_mono = now_step
                    if nxt in PATROL_PAUSE_SET:
                        self.patrol_paused = True
                        self._next_tick = now_step + PATROL_PAUSE_SEC
                        self._save_state()
                        last_save = now_step
                    else:
                        self.patrol_paused = False
                        self._next_tick += PATROL_TICK_SEC
                        if self._next_tick < now_step - 0.2:
                            self._next_tick = now_step + PATROL_TICK_SEC
                        if (now_step - last_save) >= 2.0:
                            self._save_state()
                            last_save = now_step
                elif self.moving:
                    delta = 1 if self.target_angle > self.angle else -1
                    nxt = self.angle + delta
                    self._send_angle_locked(nxt)
                    self.angle = nxt
                    self.updated_at = datetime.now(timezone.utc).isoformat()

                    now_step = time.monotonic()
                    self.patrol_paused = False
                    self.last_motion_mono = now_step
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

    def _start_patrol_locked(self) -> None:
        self._cancel_release_locked()
        self.moving = False
        self.patrol_paused = False
        self.last_motion_mono = time.monotonic()
        self.target_angle = self.angle
        self._send_angle_locked(self.angle)
        self.patrol = True
        if self.angle >= 180:
            self.patrol_dir = -1
        elif self.angle <= 0:
            self.patrol_dir = 1
        self._next_tick = time.monotonic() + PATROL_TICK_SEC
        self.cond.notify_all()

    def _meta_fields(self) -> dict:
        in_motion = bool(self.moving or (self.patrol and not self.patrol_paused))
        if self.last_motion_mono > 0.0:
            ms_since = int(max(0.0, (time.monotonic() - self.last_motion_mono) * 1000.0))
        else:
            ms_since = 999999
        still = (not in_motion) and (ms_since >= 350)
        return {
            "pin": self.pin,
            "gpio": self.pin,
            "backend": "opencr",
            "serialConnected": self.serial.is_connected(),
            "inMotion": in_motion,
            "pausedAtStop": bool(self.patrol and self.patrol_paused),
            "still": still,
            "msSinceLastMotion": ms_since,
            "patrolSpeedDps": PATROL_SPEED_DPS,
            "patrolPauseSec": PATROL_PAUSE_SEC,
            "patrolPauseAngles": list(PATROL_PAUSE_ANGLES),
            "deviceReportedAngle": self.device_reported_angle,
            "lastDeviceAckAt": self.last_device_ack_at,
        }

    def status(self) -> dict:
        with self.cond:
            return {
                "angle": self.angle,
                "targetAngle": self.target_angle,
                "moving": self.moving,
                "minAngle": 0,
                "maxAngle": 180,
                "defaultStep": DEFAULT_STEP,
                "pwmEnabled": self.pwm_enabled,
                "patrol": self.patrol,
                "updatedAt": self.updated_at,
                **self._meta_fields(),
            }

    def move(self, action: str, step=None, target_angle=None) -> dict:
        if not self.serial.is_connected():
            raise SerialUnavailableError("OpenCR USB serial device is not connected.")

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
                    "patrol": True,
                    "updatedAt": self.updated_at,
                    **self._meta_fields(),
                }

            if action == "patrol_off":
                was_moving = self.patrol and not self.patrol_paused
                self.patrol = False
                self.patrol_paused = False
                self.moving = False
                if was_moving:
                    self.last_motion_mono = time.monotonic()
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
                    "patrol": False,
                    "updatedAt": self.updated_at,
                    **self._meta_fields(),
                }

            if self.patrol:
                raise PatrolActiveError(
                    "Disable patrol mode before using manual servo controls."
                )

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
            duty_ns = self._send_angle_locked(self.angle)
            self.target_angle = new_target

            if self.target_angle == self.angle:
                self.moving = False
                self._schedule_release_locked()
            else:
                if not self.moving:
                    self._next_tick = time.monotonic() + PATROL_TICK_SEC
                self.moving = True
                self.patrol_paused = False
                self.last_motion_mono = time.monotonic()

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
                "patrol": False,
                "updatedAt": self.updated_at,
                **self._meta_fields(),
            }

    def shutdown(self) -> None:
        with self.cond:
            self._stop_all = True
            self.patrol = False
            self.moving = False
            self._cancel_release_locked()
            self.serial.write_line("SERVO:OFF")
            self.cond.notify_all()
        if self._worker.is_alive():
            self._worker.join(timeout=0.5)


def make_servo_handler(controller: OpenCRServoController, token: str):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: object) -> None:
            log(f"[servo-api] {self.address_string()} - {fmt % args}")

        def _check_access(self) -> bool:
            ip = self.client_address[0]
            if not (
                ip == "127.0.0.1"
                or ip.startswith("192.168.194.")
                or ip.startswith("192.168.1.")
            ):
                self._send_json(403, {"error": "Forbidden network"})
                return False
            auth = self.headers.get("Authorization", "")
            expected = f"Bearer {token}"
            if not hmac.compare_digest(auth, expected):
                self._send_json(401, {"error": "Unauthorized"})
                return False
            return True

        def _send_json(self, code: int, payload: dict) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if not self._check_access():
                return
            if self.path == "/status":
                self._send_json(200, controller.status())
                return
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "backend": "opencr",
                        "pin": controller.pin,
                        "serialConnected": controller.serial.is_connected(),
                    },
                )
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:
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
            except SerialUnavailableError as exc:
                self._send_json(503, {"error": str(exc)})
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})

    return Handler


def post_batch(batch: list[dict]) -> None:
    body = json.dumps({"events": batch}, separators=(",", ":")).encode("utf-8")
    req = urllib.request.Request(
        INGEST_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {INGEST_TOKEN}",
            "Content-Type": "application/json",
            "User-Agent": "jetson-opencr-telemetry/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SEC) as resp:
        if resp.status < 200 or resp.status >= 300:
            raise RuntimeError(f"Unexpected HTTP status {resp.status}")
        resp.read()


def main() -> int:
    if not INGEST_TOKEN or len(INGEST_TOKEN) < 24:
        log("FATAL: TELEMETRY_INGEST_TOKEN is missing or too short")
        return 1
    if not SERVO_API_TOKEN or len(SERVO_API_TOKEN) < 24:
        log("FATAL: SERVO_API_TOKEN is missing or too short")
        return 1

    log(
        f"Starting OpenCR telemetry + servo bridge -> {INGEST_URL} "
        f"(env_interval={ENV_MIN_INTERVAL_SEC}s flush_interval={FLUSH_INTERVAL_SEC}s "
        f"servo_api={SERVO_API_HOST}:{SERVO_API_PORT} pin={SERVO_PIN})"
    )

    serial_holder = SerialPortHolder()
    servo_controller = OpenCRServoController(
        serial_holder=serial_holder, pin=SERVO_PIN, state_path=SERVO_STATE_PATH
    )
    servo_server = ThreadingHTTPServer(
        (SERVO_API_HOST, SERVO_API_PORT),
        make_servo_handler(servo_controller, SERVO_API_TOKEN),
    )
    servo_server.daemon_threads = True
    servo_thread = threading.Thread(
        target=servo_server.serve_forever, name="opencr-servo-http", daemon=True
    )
    servo_thread.start()

    queue: deque[dict] = deque(maxlen=MAX_QUEUE_LEN)
    fd: int | None = None
    rx_buf = bytearray()
    last_env_queued_at = 0.0
    last_flush_at = time.monotonic()
    next_retry_at = 0.0
    backoff_sec = 2.0
    last_stat_log_at = time.monotonic()
    total_sent = 0
    urgent_flush = False

    try:
        while running:
            now = time.monotonic()

            if fd is None:
                try:
                    fd, real_path = open_serial()
                    rx_buf.clear()
                    serial_holder.set_fd(fd, real_path)
                    servo_controller.on_serial_connected()
                    log(f"Connected to OpenCR serial (R/W): {real_path} @ 115200 8N1")
                except Exception as err:
                    log(f"Serial open retry in 3s: {err}")
                    time.sleep(3.0)
                    continue

            timeout = 0.5
            r, _, _ = select.select([fd], [], [], timeout)
            if r:
                try:
                    chunk = os.read(fd, 4096)
                    if not chunk:
                        raise EOFError("Serial EOF")
                    rx_buf.extend(chunk)
                    while True:
                        nl_idx = rx_buf.find(b"\n")
                        if nl_idx == -1:
                            break
                        raw_line = rx_buf[:nl_idx].decode("utf-8", errors="replace").strip()
                        del rx_buf[: nl_idx + 1]
                        if not raw_line:
                            continue
                        try:
                            payload = json.loads(raw_line)
                        except json.JSONDecodeError:
                            continue
                        if not isinstance(payload, dict):
                            continue
                        ev_type = payload.get("type")
                        if ev_type in ("boot", "servo"):
                            servo_controller.handle_serial_event(payload)
                            continue
                        if ev_type not in ("env", "pir"):
                            continue

                        cur_mono = time.monotonic()
                        if ev_type == "env":
                            if cur_mono - last_env_queued_at < ENV_MIN_INTERVAL_SEC:
                                continue
                            last_env_queued_at = cur_mono
                        else:
                            urgent_flush = True

                        payload["recorded_at"] = datetime.now(timezone.utc).isoformat()
                        payload["source"] = SOURCE_NAME
                        queue.append(payload)
                except BlockingIOError:
                    pass
                except Exception as err:
                    log(f"Serial read disconnected ({err}); reconnecting...")
                    serial_holder.set_fd(None, None)
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                    fd = None

            now = time.monotonic()
            should_flush = bool(queue) and (
                urgent_flush
                or len(queue) >= 20
                or (now - last_flush_at >= FLUSH_INTERVAL_SEC)
            )
            if should_flush and now >= next_retry_at:
                batch = [queue[i] for i in range(min(len(queue), MAX_BATCH_SIZE))]
                try:
                    post_batch(batch)
                    for _ in range(len(batch)):
                        queue.popleft()
                    total_sent += len(batch)
                    urgent_flush = any(ev.get("type") == "pir" for ev in queue)
                    last_flush_at = now
                    backoff_sec = 2.0
                    next_retry_at = 0.0
                except (urllib.error.URLError, urllib.error.HTTPError, RuntimeError, OSError) as err:
                    log(f"HTTP ingest failed ({len(batch)} events buffered={len(queue)}): {err}")
                    next_retry_at = now + backoff_sec
                    backoff_sec = min(30.0, backoff_sec * 2.0)

            if now - last_stat_log_at >= 300.0:
                log(
                    f"Heartbeat: total_sent={total_sent} queued={len(queue)} "
                    f"servo_angle={servo_controller.angle} patrol={servo_controller.patrol}"
                )
                last_stat_log_at = now

    finally:
        servo_controller.shutdown()
        servo_server.shutdown()
        servo_server.server_close()
        serial_holder.set_fd(None, None)
        if queue:
            try:
                batch = list(queue)[:MAX_BATCH_SIZE]
                post_batch(batch)
            except Exception:
                pass
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass

    log("Telemetry + servo bridge stopped cleanly.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
