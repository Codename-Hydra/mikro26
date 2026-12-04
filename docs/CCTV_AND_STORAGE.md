# CCTV Streaming, Cloud Archival & Pan Servo Control

## 1. Raspberry Pi Video & Telemetry Pipeline

1. **PIR Motion Sensor ([`raspberry-pi/scripts/rpi-pir-monitor.py`](../raspberry-pi/scripts/rpi-pir-monitor.py))**:
   - Monitors `GPIO17` rising/falling edges (`rpi-pir-monitor.service`), logs events to `/var/log/rpi-pir-events.log`, persists counts to `/var/lib/rpi-monitor/pir-state.json`, and publishes tmpfs state to `/run/rpi-stream/pir.json`.
2. **HUD Telemetry Writer ([`raspberry-pi/scripts/rpi-stream-telemetry.py`](../raspberry-pi/scripts/rpi-stream-telemetry.py))**:
   - Samples CPU %, RAM, GPU %, core voltage, SoC temperature, fan RPM, DHT11 temperature & humidity (`GPIO4` IIO with `30s` stale hold fallback), and PIR status every `1.0s` (`rpi-stream-telemetry.service`) and atomically updates `/run/rpi-stream/telemetry.txt`.
3. **RTMP Streamer ([`raspberry-pi/scripts/rpi-rtmp-stream.sh`](../raspberry-pi/scripts/rpi-rtmp-stream.sh))**:
   - Captures `1280x960 @ 30fps` MJPEG + USB audio, burns 3 adaptive-contrast (`boxblur` + luma threshold + `alphamerge`) overlays (timestamp, camera label, telemetry block), encodes `x264 ultrafast zerolatency 3500k` + `AAC 128k`, and pushes to `rtmp://192.168.194.124:1935/cctv` (`rpi-rtmp-stream.service`).

---

## 2. VPS MediaMTX, HLS Proxy & Backblaze B2 Retention

- **MediaMTX ([`vps/mediamtx/mediamtx.yml`](../vps/mediamtx/mediamtx.yml))**:
  - Accepts RTMP on `:1935` (firewalled via `iptables` to `zt+` and `lo` only).
  - Remuxes live fMP4 HLS on `127.0.0.1:8888` (`/cctv/index.m3u8`).
  - Records 5-minute fMP4 segments (`recordSegmentDuration: 5m`) to `/var/lib/cctv-recordings/cctv/` and invokes `/usr/local/sbin/cctv-s3.py upload` on each completed segment.
- **S3 Archival & 3-Day Prune ([`vps/scripts/cctv-s3.py`](../vps/scripts/cctv-s3.py))**:
  - Uses `flock` lock (`/run/lock/cctv-s3-upload.lock`) to serialize segment uploads.
  - Uploads clips to **Backblaze B2** (`https://s3.us-west-000.backblazeb2.com`, bucket `cctv-humanoid`) under `recordings/YYYY-MM-DD/<clip>.mp4`, sets 3-day bucket lifecycle expiration, and deletes local + B2 clips older than `72h` (`cctv-prune.timer` every `5m`).

---

## 3. GPIO18 Servo HTTP API & Patrol Mode

- **Pi Daemon ([`raspberry-pi/scripts/rpi-servo-api.py`](../raspberry-pi/scripts/rpi-servo-api.py))**:
  - Listens on `:8765` (ZeroTier `192.168.194.*` & `127.0.0.1` + Bearer token `/etc/rpi-servo/token`).
  - Unified `_motion_loop` (`20°/s`, `1°` every `50 ms`) drives `pwm_pio@12` (`50 Hz`):
    - **Patrol Mode (`patrol_on` / `patrol_off`)**: continuously sweeps `0° ↔ 180°` at `20°/s`, holding `1.0s` at `0°, 30°, 60°, 90°, 120°, 150°, 180°`. Returns `HTTP 409 Conflict` on manual move attempts while active.
    - **Manual Mode (`left`, `right`, `center`, `set`)**: non-blocking smooth ramp at `20°/s` toward `targetAngle` (redirectable mid-sweep), releasing PWM (`enable=0`) `0.75s` after settling.
- **Superadmin Web UI ([`web-portal/src/components/cctv-panel.tsx`](../web-portal/src/components/cctv-panel.tsx))**:
  - Accessible exclusively to `superadmin` users on `/admin` (`CCTV` tab).
  - Includes live HLS playback (`hls.js`), on-demand past-footage browser/streaming/download via [`web-portal/src/app/api/admin/cctv/`](../web-portal/src/app/api/admin/cctv/), Patrol Mode toggle, and smooth manual pan controls.
