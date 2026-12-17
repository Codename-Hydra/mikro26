#!/usr/bin/env python3
"""Persistent Raspberry Pi -> Arduino Uno serial heartbeat service.

Maintains a single persistent 115200 8N1 connection to the connected Arduino
serial device and transmits ``ALIVE\\n`` once every second.
"""

import glob
import logging
import os
import signal
import sys
import termios
import time

import serial

DEFAULT_BAUD = int(os.environ.get("ARDUINO_SERIAL_BAUD", "115200"))
DEFAULT_INTERVAL = float(os.environ.get("ARDUINO_HEARTBEAT_INTERVAL", "1.0"))
DEFAULT_MESSAGE = os.environ.get("ARDUINO_HEARTBEAT_MESSAGE", "ALIVE")
BOOT_SETTLE_SEC = float(os.environ.get("ARDUINO_BOOT_SETTLE_SEC", "2.0"))
RECONNECT_DELAY_SEC = float(os.environ.get("ARDUINO_RECONNECT_DELAY_SEC", "2.0"))
CONFIGURED_PORT = os.environ.get("ARDUINO_SERIAL_PORT", "").strip()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
log = logging.getLogger("rpi-arduino-heartbeat")

_running = True


def _handle_signal(signum, _frame):
    global _running
    log.info("Received signal %s, shutting down...", signum)
    _running = False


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


def drain_input(ser: serial.Serial) -> None:
    """Discard/log any bytes sent back by the Arduino without blocking."""
    waiting = ser.in_waiting
    if waiting <= 0:
        return
    data = ser.read(waiting)
    if data:
        text = data.decode("utf-8", errors="replace").strip()
        if text:
            log.info("Arduino RX: %s", text)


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
    log.info("Opened %s at %d baud; waiting %.1fs for Arduino boot settle", port, DEFAULT_BAUD, BOOT_SETTLE_SEC)

    deadline = time.monotonic() + BOOT_SETTLE_SEC
    while _running and time.monotonic() < deadline:
        time.sleep(min(0.1, max(0.0, deadline - time.monotonic())))
    return ser


def run() -> int:
    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    payload = f"{DEFAULT_MESSAGE}\n".encode("ascii")
    ser: serial.Serial | None = None
    last_missing_log = 0.0

    while _running:
        if ser is None:
            port = resolve_serial_port()
            if not port:
                now = time.monotonic()
                if now - last_missing_log >= 10.0:
                    log.warning("No Arduino serial device found; retrying every %.1fs", RECONNECT_DELAY_SEC)
                    last_missing_log = now
                time.sleep(RECONNECT_DELAY_SEC)
                continue

            try:
                ser = open_arduino(port)
                next_tick = time.monotonic()
            except (serial.SerialException, OSError) as exc:
                log.error("Failed to open %s: %s", port, exc)
                ser = None
                time.sleep(RECONNECT_DELAY_SEC)
                continue

        try:
            drain_input(ser)
            ser.write(payload)
            ser.flush()
        except (serial.SerialException, OSError) as exc:
            log.error("Serial write error on %s: %s; reconnecting", ser.port, exc)
            try:
                ser.close()
            except Exception:
                pass
            ser = None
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
