# CCTV Streaming, Cloud Archival & Pan Servo Control

## 1. Active Video Pipeline (NVIDIA Jetson Orin Nano Super)

The USB webcam (`046d:081b`) was moved from the Raspberry Pi to the **NVIDIA Jetson Orin Nano Super** (`atom-desktop`, user `usr1`) on the same LAN (`192.168.1.0/24`), omitting Raspberry Pi-specific telemetry overlays:

1. **RTMP Streamer ([`jetson/scripts/jetson-rtmp-stream.sh`](../jetson/scripts/jetson-rtmp-stream.sh))**:
   - Installed at `/home/usr1/.local/bin/jetson-rtmp-stream.sh` using static `ffmpeg` (`~/.local/bin/ffmpeg`, `N-129501-g48f73e9288-20261204`).
   - Resolves `/dev/v4l/by-id/usb-046d_081b_*-video-index0` (fallback `/dev/video0`).
   - Captures **`1280x720 @ 15fps`** MJPEG (`-use_wallclock_as_timestamps 1`) and native hardware ALSA audio via `arecord -D hw:CARD=U0x46d0x81b,DEV=0 -f S16_LE -c 1 -r 48000 -B 2000000 -F 100000` (2 s ring buffer) piped into `ffmpeg` (`-use_wallclock_as_timestamps 1 -f s16le -ar 48000 -ac 1 -i pipe:0`, resampled with `aformat=channel_layouts=stereo,highpass=f=100,aresample=async=1000:first_pts=0`).
   - Uses `-filter_complex` to split the decoded `yuv420p` stream before OSD overlays (`[0:v]setpts=PTS-STARTPTS,format=yuv420p,split=2[v_rtmp_in][v_ai_in]`):
     - Branch 1 (`[v_rtmp]`) burns two lightweight `drawtext` overlays (`%{localtime\:%Y-%m-%d %T}` at top-left `24,24` and `RUANG KERJA HUMANOID` at bottom-right `w-tw-24,h-th-24`), encoding `libx264 ultrafast zerolatency` (`-threads 4`, `2500k` CBR, `-g 30 -keyint_min 30` for 2 s keyframes) + `AAC 128k 44.1kHz stereo` with `-thread_queue_size 512 -tcp_nodelay 1` to `rtmp://192.168.1.107:1935/cctv` (forwarded by Pi `iptables` DNAT/MASQUERADE over ZeroTier to `192.168.194.124:1935`).
     - Branch 2 (`[v_ai]`) downsamples to `fps=2` and writes clean pre-OSD MJPEG snapshots atomically (`-update 1 -atomic_writing 1`) to `/dev/shm/jetson-cam-latest.jpg` for [`jetson-face-recog.py`](../jetson/scripts/jetson-face-recog.py).
2. **Boot Auto-Start ([`jetson/systemd/jetson-rtmp-stream.service`](../jetson/systemd/jetson-rtmp-stream.service))**:
   - Installed as a user systemd service (`/home/usr1/.config/systemd/user/jetson-rtmp-stream.service`) with `Nice=0`, `TimeoutStopSec=10`, and `KillMode=control-group`.
   - Enabled via `systemctl --user enable --now jetson-rtmp-stream.service` plus `loginctl enable-linger usr1` so the stream starts automatically on boot without requiring an interactive user login.

### Legacy Raspberry Pi Video & Active Pi Sensors

1. **PIR Motion Sensor ([`raspberry-pi/scripts/rpi-pir-monitor.py`](../raspberry-pi/scripts/rpi-pir-monitor.py))**:
   - Still active on Pi (`rpi-pir-monitor.service`). Monitors `GPIO17` rising/falling edges, logs events to `/var/log/rpi-pir-events.log`, persists counts to `/var/lib/rpi-monitor/pir-state.json`, and publishes tmpfs state to `/run/rpi-stream/pir.json`.
2. **HUD Telemetry Writer ([`raspberry-pi/scripts/rpi-stream-telemetry.py`](../raspberry-pi/scripts/rpi-stream-telemetry.py))**:
   - Still active on Pi (`rpi-stream-telemetry.service`). Samples CPU %, RAM, GPU %, core voltage, SoC temperature, fan RPM, DHT11 temperature & humidity (`GPIO4` IIO with `30s` stale hold fallback), and PIR status every `1.0s`, updating `/run/rpi-stream/telemetry.txt`.
3. **Legacy Pi RTMP Streamer ([`raspberry-pi/scripts/rpi-rtmp-stream.sh`](../raspberry-pi/scripts/rpi-rtmp-stream.sh))**:
   - **`rpi-rtmp-stream.service` is currently `disabled` / `inactive`** since the camera moved to the Jetson Orin; kept in the repository as fallback if the webcam is moved back to the Pi.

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

## 3. OpenCR Pin 9 Servo HTTP API & Patrol Mode

- **Jetson-OpenCR Daemon ([`jetson/scripts/jetson-opencr-telemetry.py`](../jetson/scripts/jetson-opencr-telemetry.py))**:
  - Migrated from the retired Raspberry Pi `GPIO18` `rpi-servo-api.py` service to Jetson Orin + OpenCR 1.0 (`SERVO_API_URL=http://192.168.1.122:8765`, routed via Pi ZeroTier).
  - Listens on `:8765` (`192.168.194.*`, `192.168.1.*`, and `127.0.0.1` + Bearer `SERVO_API_TOKEN`) and shares the single `/dev/ttyACM0` (`115200` 8N1) USB CDC connection read-write with the OpenCR sensor collector.
  - Unified `_motion_loop` (`20°/s`, `1°` every `50 ms`) sends `SERVO:SET:<deg>` / `SERVO:OFF` to [`dht11_opencr.ino`](../opencr/dht11_opencr/dht11_opencr.ino) driving OpenCR Pin `9` (`TIM9_CH2`, `50 Hz`, `500–2500 us`):
    - **Patrol Mode (`patrol_on` / `patrol_off`)**: continuously sweeps `0° ↔ 180°` at `20°/s`, holding `1.0s` at `0°, 30°, 60°, 90°, 120°, 150°, 180°`. Returns `HTTP 409 Conflict` on manual move attempts while active.
    - **Manual Mode (`left`, `right`, `center`, `set`)**: non-blocking smooth ramp at `20°/s` toward `targetAngle` (redirectable mid-sweep), releasing PWM (`SERVO:OFF`, 0% duty) `0.75s` after settling.
- **Superadmin Web UI ([`web-portal/src/components/cctv-panel.tsx`](../web-portal/src/components/cctv-panel.tsx))**:
  - Accessible exclusively to `superadmin` users on `/admin` (`CCTV` tab).
  - Includes live HLS playback (`hls.js`), on-demand past-footage browser/streaming/download via [`web-portal/src/app/api/admin/cctv/`](../web-portal/src/app/api/admin/cctv/), Patrol Mode toggle, and smooth manual pan controls.
