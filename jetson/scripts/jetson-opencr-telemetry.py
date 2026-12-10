#!/usr/bin/env python3
"""Read OpenCR JSON sensor lines at 115200 baud and stream telemetry to mnm.gabrielseto.dev."""

from collections import deque
from datetime import datetime, timezone
import json
import os
import select
import signal
import sys
import termios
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

running = True


def _handle_sig(_signum: int, _frame: object) -> None:
    global running
    running = False


signal.signal(signal.SIGTERM, _handle_sig)
signal.signal(signal.SIGINT, _handle_sig)


def log(msg: str) -> None:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    print(f"[{ts}] {msg}", flush=True)


def open_serial() -> tuple[int, str]:
    candidates = [PREFERRED_DEV]
    if PREFERRED_DEV != FALLBACK_DEV:
        candidates.append(FALLBACK_DEV)

    last_err: Exception | None = None
    for path in candidates:
        if not os.path.exists(path):
            continue
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK)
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
    raise FileNotFoundError(f"OpenCR serial device not found ({PREFERRED_DEV} / {FALLBACK_DEV})")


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

    log(
        f"Starting OpenCR telemetry collector -> {INGEST_URL} "
        f"(env_interval={ENV_MIN_INTERVAL_SEC}s flush_interval={FLUSH_INTERVAL_SEC}s)"
    )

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
                    log(f"Connected to OpenCR serial: {real_path} @ 115200 8N1")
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
                log(f"Heartbeat: total_sent={total_sent} queued={len(queue)}")
                last_stat_log_at = now

    finally:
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

    log("Telemetry collector stopped cleanly.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
