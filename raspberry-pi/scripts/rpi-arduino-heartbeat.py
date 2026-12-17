#!/usr/bin/env python3
"""Persistent Raspberry Pi -> Arduino Uno serial heartbeat & watchdog logger.

Maintains a single persistent 115200 8N1 connection to the connected Arduino:
- Sends ``ALIVE\\n`` every 1.0 second.
- Syncs wall-clock UTC Unix time via ``TIME:<epoch>\\n`` every 10.0 seconds
  and upon opening the port.
- Requests/receives ``WD_EVENT:...`` broadcasts from Arduino EEPROM and logs
  every new D9 watchdog event permanently without duplicates.
"""

from datetime import datetime, timezone
import glob
import json
import logging
import os
import re
import signal
import sys
import termios
import time

import serial

DEFAULT_BAUD = int(os.environ.get("ARDUINO_SERIAL_BAUD", "115200"))
DEFAULT_INTERVAL = float(os.environ.get("ARDUINO_HEARTBEAT_INTERVAL", "1.0"))
TIME_SYNC_INTERVAL = float(os.environ.get("ARDUINO_TIME_SYNC_INTERVAL", "10.0"))
DEFAULT_MESSAGE = os.environ.get("ARDUINO_HEARTBEAT_MESSAGE", "ALIVE")
BOOT_SETTLE_SEC = float(os.environ.get("ARDUINO_BOOT_SETTLE_SEC", "2.0"))
RECONNECT_DELAY_SEC = float(os.environ.get("ARDUINO_RECONNECT_DELAY_SEC", "2.0"))
CONFIGURED_PORT = os.environ.get("ARDUINO_SERIAL_PORT", "").strip()
WATCHDOG_LOG_PATH = os.environ.get(
    "ARDUINO_WATCHDOG_LOG_PATH", "/var/log/rpi-arduino-watchdog.log"
)
WATCHDOG_STATE_PATH = os.environ.get(
    "ARDUINO_WATCHDOG_STATE_PATH", "/var/lib/rpi-monitor/arduino-watchdog-events.json"
)
MIN_VALID_EPOCH = 1700000000

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("rpi-arduino-heartbeat")

_running = True
_LOG_KEY_RE = re.compile(r"\bkey=([^\s]+)")


def _handle_signal(signum, _frame):
    global _running
    log.info("Received signal %s, shutting down...", signum)
    _running = False


class WatchdogEventLogger:
    """Appends permanent deduplicated Arduino watchdog event records to disk."""

    def __init__(self, log_path: str, state_path: str) -> None:
        self.log_path = log_path
        self.state_path = state_path
        self.events: list[dict] = []
        self.seen_keys: set[str] = set()
        self._ensure_dirs()
        self._load_existing()

    def _ensure_dirs(self) -> None:
        for path in (self.log_path, self.state_path):
            parent = os.path.dirname(path)
            if parent:
                os.makedirs(parent, exist_ok=True)

    def _load_existing(self) -> None:
        if os.path.exists(self.state_path):
            try:
                with open(self.state_path, "r", encoding="utf-8") as fh:
                    data = json.load(fh)
                loaded = data.get("events", [])
                if isinstance(loaded, list):
                    for item in loaded:
                        if isinstance(item, dict) and item.get("key"):
                            self.events.append(item)
                            self.seen_keys.add(str(item["key"]))
            except Exception as exc:
                log.warning("Could not read state file %s: %s", self.state_path, exc)

        if os.path.exists(self.log_path):
            try:
                with open(self.log_path, "r", encoding="utf-8") as fh:
                    for line in fh:
                        match = _LOG_KEY_RE.search(line)
                        if match:
                            self.seen_keys.add(match.group(1))
            except Exception as exc:
                log.warning("Could not scan log file %s: %s", self.log_path, exc)

    def _save_state_atomic(self) -> None:
        tmp_path = f"{self.state_path}.tmp.{os.getpid()}"
        payload = {"events": self.events}
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, self.state_path)

    @staticmethod
    def _parse_event(line: str) -> dict | None:
        parts = line.split(":")
        if len(parts) not in (5, 7) or parts[0] != "WD_EVENT":
            return None
        try:
            event_id = int(parts[1])
            trigger_epoch = int(parts[2])
            uptime_sec = int(parts[3])
            time_valid = int(parts[4]) == 1 and trigger_epoch >= MIN_VALID_EPOCH
            pin = int(parts[5]) if len(parts) == 7 else 9
            pulse_ms = int(parts[6]) if len(parts) == 7 else 1000
        except ValueError:
            return None

        key = (
            f"{event_id}:{trigger_epoch}:1"
            if time_valid
            else f"{event_id}:{uptime_sec}:0"
        )
        return {
            "key": key,
            "eventId": event_id,
            "triggerEpoch": trigger_epoch if time_valid else None,
            "uptimeSec": uptime_sec,
            "timeValid": time_valid,
            "pin": pin,
            "pulseMs": pulse_ms,
        }

    def record_if_new(self, line: str) -> bool:
        parsed = self._parse_event(line)
        if not parsed:
            log.warning("Ignoring malformed WD_EVENT line: %s", line)
            return False

        key = parsed["key"]
        if key in self.seen_keys:
            return False

        now_local = datetime.now(timezone.utc).astimezone()
        logged_at_local = now_local.isoformat(timespec="seconds")

        if parsed["timeValid"] and parsed["triggerEpoch"] is not None:
            dt_utc = datetime.fromtimestamp(parsed["triggerEpoch"], tz=timezone.utc)
            dt_local = dt_utc.astimezone(now_local.tzinfo)
            trigger_utc = dt_utc.isoformat(timespec="seconds")
            trigger_local = dt_local.isoformat(timespec="seconds")
        else:
            trigger_utc = "UNSYNCED"
            trigger_local = "UNSYNCED"

        entry = {
            **parsed,
            "triggerIsoLocal": trigger_local,
            "triggerIsoUtc": trigger_utc,
            "loggedAtLocal": logged_at_local,
        }

        log_line = (
            f"{logged_at_local} [WD_EVENT] "
            f"trigger_local={trigger_local} trigger_utc={trigger_utc} "
            f"id={parsed['eventId']} pin=D{parsed['pin']} pulse_ms={parsed['pulseMs']} "
            f"arduino_uptime_s={parsed['uptimeSec']} time_valid={1 if parsed['timeValid'] else 0} "
            f"key={key}\n"
        )
        with open(self.log_path, "a", encoding="utf-8") as fh:
            fh.write(log_line)
            fh.flush()
            os.fsync(fh.fileno())

        self.events.append(entry)
        self.seen_keys.add(key)
        self._save_state_atomic()

        log.warning(
            "Logged NEW Arduino watchdog event id=%s trigger_local=%s D%s HIGH %sms (uptime=%ss)",
            parsed["eventId"],
            trigger_local,
            parsed["pin"],
            parsed["pulseMs"],
            parsed["uptimeSec"],
        )
        return True


def resolve_serial_port() -> str | None:
    """Resolve the configured or auto-detected Arduino serial device path."""
    if CONFIGURED_PORT:
        return CONFIGURED_PORT if os.path.exists(CONFIGURED_PORT) else None

    for pattern in (
        "/dev/serial/by-id/usb-Arduino*",
        "/dev/ttyACM*",
        "/dev/ttyUSB*",
    ):
        matches = sorted(glob.glob(pattern))
        if matches:
            return matches[0]
    return None


def disable_hupcl(fd: int) -> None:
    """Clear HUPCL so closing the port does not drop DTR unnecessarily."""
    attrs = termios.tcgetattr(fd)
    attrs[2] &= ~termios.HUPCL
    termios.tcsetattr(fd, termios.TCSANOW, attrs)


def process_rx_buffer(
    ser: serial.Serial, rx_buf: bytearray, event_logger: WatchdogEventLogger
) -> None:
    """Read available bytes into a line buffer and handle complete Arduino lines."""
    waiting = ser.in_waiting
    if waiting <= 0:
        return
    data = ser.read(waiting)
    if not data:
        return

    rx_buf.extend(data)
    while True:
        nl_idx = rx_buf.find(b"\n")
        if nl_idx < 0:
            break
        raw_line = bytes(rx_buf[:nl_idx])
        del rx_buf[: nl_idx + 1]
        line = raw_line.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        if line.startswith("WD_EVENT:"):
            event_logger.record_if_new(line)
        else:
            log.info("Arduino RX: %s", line)

    if len(rx_buf) > 4096:
        del rx_buf[:-1024]


def open_arduino(port: str) -> serial.Serial:
    """Open serial port at configured baud and allow Uno bootloader to settle."""
    ser = serial.Serial(
        port=port,
        baudrate=DEFAULT_BAUD,
        bytesize=serial.EIGHTBITS,
        parity=serial.PARITY_NONE,
        stopbits=serial.STOPBITS_ONE,
        timeout=0.1,
        write_timeout=1.0,
        rtscts=False,
        dsrdtr=False,
    )
    try:
        disable_hupcl(ser.fileno())
    except termios.error as exc:
        log.warning("Could not clear HUPCL on %s: %s", port, exc)

    ser.reset_input_buffer()
    ser.reset_output_buffer()
    log.info(
        "Opened %s at %d baud; waiting %.1fs for Arduino boot settle",
        port,
        DEFAULT_BAUD,
        BOOT_SETTLE_SEC,
    )

    deadline = time.monotonic() + BOOT_SETTLE_SEC
    while _running and time.monotonic() < deadline:
        time.sleep(min(0.1, max(0.0, deadline - time.monotonic())))
    return ser


def send_time_sync(ser: serial.Serial) -> bool:
    """Send current Unix UTC epoch seconds to Arduino if Pi clock is valid."""
    epoch = int(time.time())
    if epoch < MIN_VALID_EPOCH:
        return False
    ser.write(f"TIME:{epoch}\n".encode("ascii"))
    return True


def run() -> int:
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    event_logger = WatchdogEventLogger(WATCHDOG_LOG_PATH, WATCHDOG_STATE_PATH)
    payload = f"{DEFAULT_MESSAGE}\n".encode("ascii")
    ser: serial.Serial | None = None
    rx_buf = bytearray()
    last_missing_log = 0.0
    last_time_sync = 0.0
    next_tick = 0.0

    while _running:
        if ser is None:
            port = resolve_serial_port()
            if not port:
                now = time.monotonic()
                if now - last_missing_log >= 10.0:
                    log.warning(
                        "No Arduino serial device found; retrying every %.1fs",
                        RECONNECT_DELAY_SEC,
                    )
                    last_missing_log = now
                time.sleep(RECONNECT_DELAY_SEC)
                continue

            try:
                ser = open_arduino(port)
                rx_buf.clear()
                process_rx_buffer(ser, rx_buf, event_logger)
                if send_time_sync(ser):
                    last_time_sync = time.monotonic()
                else:
                    last_time_sync = 0.0
                ser.write(b"GET_EVENTS\n")
                ser.flush()
                next_tick = time.monotonic()
            except (serial.SerialException, OSError) as exc:
                log.error("Failed to open %s: %s", port, exc)
                if ser is not None:
                    try:
                        ser.close()
                    except Exception:
                        pass
                ser = None
                time.sleep(RECONNECT_DELAY_SEC)
                continue

        try:
            process_rx_buffer(ser, rx_buf, event_logger)
            ser.write(payload)
            now_mono = time.monotonic()
            if now_mono - last_time_sync >= TIME_SYNC_INTERVAL:
                if send_time_sync(ser):
                    last_time_sync = now_mono
            ser.flush()
        except (serial.SerialException, OSError) as exc:
            log.error("Serial error on %s: %s; reconnecting", ser.port, exc)
            try:
                ser.close()
            except Exception:
                pass
            ser = None
            rx_buf.clear()
            time.sleep(RECONNECT_DELAY_SEC)
            continue

        next_tick += DEFAULT_INTERVAL
        sleep_for = next_tick - time.monotonic()
        if sleep_for < -DEFAULT_INTERVAL:
            next_tick = time.monotonic()
            sleep_for = 0.0
        while _running and sleep_for > 0:
            step = min(0.2, sleep_for)
            time.sleep(step)
            sleep_for = next_tick - time.monotonic()

    if ser is not None:
        try:
            ser.close()
        except Exception:
            pass
    log.info("Stopped.")
    return 0


if __name__ == "__main__":
    sys.exit(run())
