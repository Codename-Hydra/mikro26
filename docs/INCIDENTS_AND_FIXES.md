# Incidents, Diagnostics & Fixes Log

## 1. Raspberry Pi `05:32–10:00` Offline Incident & Monitoring
- **Symptom**: Pi went unreachable ~`05:32`–`10:00` local time with persistent logs unavailable from the gap.
- **Setup Added**: Installed persistent `systemd-journald` + `rsyslog`, `logrotate` ([`raspberry-pi/logrotate/rpi-monitor`](../raspberry-pi/logrotate/rpi-monitor)), and [`raspberry-pi/scripts/rpi-interruption-logger.py`](../raspberry-pi/scripts/rpi-interruption-logger.py) (`rpi-boot-forensics.service` + `rpi-health-monitor.service`) recording PMIC reset/power rails, throttling flags, thermals, and ZeroTier health.

## 2. `vpn1.gabrielseto.dev` Cloudflare Bad Gateway (Two Occurrences)
- **Root Causes**:
  1. VPS had only `512M` swap alongside `Next.js` + `MediaMTX` + `PostgreSQL` + `OpenVPN`, causing severe OOM pressure / swap thrashing (`next-server` killed or starved) and transient `cloudflared` QUIC disconnect issues.
  2. During `cctv-s3.py upload`, concurrent uploads or stalled B2 transfers overlapped.
- **Fixes**:
  - Expanded `/swapfile` on VPS to `4.0G`.
  - Pinned `cloudflared` to HTTP/2 (`--protocol http2`) via [`vps/systemd/cloudflared.service.d/protocol.conf`](../vps/systemd/cloudflared.service.d/protocol.conf).
  - Enabled `MemoryHigh` / `MemoryMax` guards on `vpn-portal.service` & `mediamtx.service`, and added `flock` locking + timeouts in `cctv-s3.py`.

## 3. Browser "Page Unresponsive" Freeze on `/admin` CCTV Tab
- **Root Causes**:
  - Calling `useKumoToastManager()` produced an unstable `toast` object on every render; putting `toast` in `loadData`'s `useCallback` dependencies triggered an infinite re-fetch/re-render loop when combined with a 15s parent overview timer and unthrottled `hls.js` fatal recovery retries.
  - `recordings.length` clips all auto-mounted or triggered heavy S3/stream churn.
- **Fixes** in [`web-portal/src/components/cctv-panel.tsx`](../web-portal/src/components/cctv-panel.tsx), [`admin-console.tsx`](../web-portal/src/components/admin-console.tsx), and [`recordings/stream/route.ts`](../web-portal/src/app/api/admin/cctv/recordings/stream/route.ts):
  - Stabilized toast via `toastRef`, paused parent 15s overview timer while `tab === "cctv"`, added exponential backoff (up to 4 retries) on `hls.js` recovery, switched archived `<video>` to click-to-load `preload="metadata"` without autoplay, and added a `180s` in-memory S3 presign cache in [`recordings/stream/route.ts`](../web-portal/src/app/api/admin/cctv/recordings/stream/route.ts).

## 4. OpenVPN Speedtest (~10 Mbps) & CAT 6 `100Mb/s` Downshift Investigation
- **Findings**:
  1. Pi `eth0` (`Broadcom BCM54213PE`) booted at `1Gbps/Full`, then flapped 9 times on `Dec 3 02:42` and downshifted to `100Mb/s Full`. After reseating the CAT 6 cable (`Dec 4 09:14:57`), `eth0` restored to `1000Mb/s Full` (direct Pi speed jumped from `84.6 / 72.4 Mbps` to **`341.1 Mbps` down / `208.0 Mbps` up**; raw ZeroTier `Pi → VPS` jumped to **`211.26 Mbps`**; single-stream OpenVPN test download on VPS reached **`115.5 Mbps`**).
  2. Remaining upload bottleneck (`~3.97 Mbps` single-stream HTTP over OpenVPN, `16.66 Mbps` raw TCP `VPS → Pi`) was isolated to `1.3%–3.6%` UDP loss on the `VPS → Pi` ZeroTier path (`MTU 2800` fragmentation over `1500`-MTU `ens3`, `cubic` unpaced bursts, and `net.core.rmem_max = 212992` causing `+206 UdpRcvbufErrors` during 4-stream tests).

## 5. USB Webcam Reconnect & `/dev/video0` Missing
- **Root Cause**: During cable/USB events (`Dec 4 09:14:38`), the Logitech C310 (`046d:081b`) re-enumerated as `/dev/video1` while `rpi-rtmp-stream.sh` hardcoded `/dev/video0`.
- **Fix**: Updated `rpi-rtmp-stream.sh` to resolve `/dev/v4l/by-id/usb-046d_081b_*-video-index0` dynamically before falling back to `/dev/video0`.

## 6. Raspberry Pi Unclean Power-Loss Reboot (`2026-12-06`)
- **Findings**: Forensics confirmed an abrupt power loss after `2026-12-05T22:09:28Z` (`rsts=1000`, `EXT4` orphan cleanup on boot at `2026-12-06 10:49:33 WIB`) with no software crash or thermal trip. All services and `iptables` NAT rules restored automatically on boot.

## 7. Jetson Camera Stream Freeze, Audio-Only Black Archive & Offline Live HLS (`2026-12-06`–`2026-12-07`)
- **Symptoms**: Live stream showed completely offline (`"hlsLive": false`), while archived B2 MP4 clips showed a black screen with sporadic/choppy audio.
- **Root Causes**:
  1. **CPU Starvation (`NI=19` vs. `NI=0` Gazebo/ROS)**: User `atom`'s continuous ROS Noetic / Gazebo workloads (`krpc-ab.service`, `krpc-rosbag-sync.service`, `gzserver`, `rviz`, `mission.py`, `rosbag`, `republish`) pushed the 6-core Orin Nano to `load average 8.49–11.13` at `NI=0`, while the streaming processes (`bash`, `arecord`, `ffmpeg`) were running at lowest priority (`NI=19`) alongside heavy CPU OSD filtering (`1280x960` + dual `boxblur`/`alphamerge`/`overlay`).
  2. **ALSA Overruns & A/V Timestamp Drift**: Under starvation, `arecord` suffered `1,884` `overrun!!!` buffer drops (up to `3.9 s` each). Because `pipe:0` (`s16le`) counted audio PTS by sample count while `/dev/video0` (`v4l2`) used wallclock timestamps, dropped audio accumulated up to `36m 55s` of PTS lag.
  3. **Video Pipeline Freeze & MediaMTX HLS Crash**: `ffmpeg`'s video threads stalled in `futex_wait_queue_me`, only bursting ~38–41 frames every ~37 minutes while streaming continuous AAC audio (`~130 kbps`). Archived MP4s contained mostly/only choppy audio (`~4.93 MB` audio-only clips), and at `2026-12-07 00:55:13 UTC` (`07:55:13 WIB`) MediaMTX's fMP4 HLS muxer crashed (`muxer error: reached maximum segment size`) waiting for video keyframes.
- **Fixes** in [`jetson/scripts/jetson-rtmp-stream.sh`](../jetson/scripts/jetson-rtmp-stream.sh) and [`jetson/systemd/jetson-rtmp-stream.service`](../jetson/systemd/jetson-rtmp-stream.service):
  - Switched `arecord` to native `hw:CARD=U0x46d0x81b,DEV=0` (`S16_LE`, `1` ch, `48000 Hz`) with a **2 s ring buffer** (`-B 2000000 -F 100000`).
  - Anchored both inputs with `-use_wallclock_as_timestamps 1` + `aresample=async=1000:first_pts=0` to prevent A/V timestamp divergence.
  - Lowered encoding to `1280x720 @ 15fps` (`2500k`, `-g 30`, `-threads 4`, `-thread_queue_size 512`, `-tcp_nodelay 1`) and replaced dual `boxblur`/`alphamerge`/`overlay` branches with fast linear `-vf` `drawtext` boxes.
  - Set `Nice=0`, `TimeoutStopSec=10`, and `KillMode=control-group` on `jetson-rtmp-stream.service` and restarted it, restoring `NI=0`, steady `15 fps` with zero overruns, `"hlsLive": true`, and synchronized MP4 recordings.

## 8. Jetson Stream Interruptions Under `krpc-watchdog` `NI=19` Demotion (`2026-12-13`–`2026-12-14`)
- **Symptoms**: After adding `arecord --fatal-errors` and the FIFO watchdog in [`jetson/scripts/jetson-rtmp-stream.sh`](../jetson/scripts/jetson-rtmp-stream.sh), the live stream interrupted and restarted every `18–60 s` (`126` overrun restarts starting `2026-12-13T23:03+07:00`), breaking HLS (`session not found`) and fragmenting VPS B2 archives into 1–14 MB clips with `detected drift between recording duration and absolute time, resetting`.
- **Root Cause**: `/home/atom/krpc/native/krpc-watchdog.sh` (running every 5 min as `root`) reniced `jetson-rtmp-stream.sh` and `ffmpeg` to `NI=19` and `ionice -c3` (`idle`). After a `22:54` restart, spawned `arecord` children inherited `NI=19` + `ionice -c3`. Against 15–31 runnable `NI=0` threads in `krpc-ab.service` (`gzserver`, `mission.py`, `rosbag`, `judge.py`, `rviz`, `load average ~13.37`), `arecord` was starved for >2 s (overflowing `-B 2000000`), causing `--fatal-errors` to exit and the watchdog to kill `ffmpeg`.
- **Fixes (Priority Inversion Above `krpc`)**:
  - Added `/etc/security/limits.d/99-performance.conf` ([`99-performance.conf`](../jetson/systemd/system/99-performance.conf)) granting `usr1` `nice -20` and `rtprio 99` across `systemd --user` PAM resets.
  - Added root systemd drop-ins ([`jetson/systemd/system/`](../jetson/systemd/system/)) setting `CPUWeight=10000`, `IOWeight=10000`, `IOSchedulingClass=realtime`, `LimitNICE=-20`, `LimitRTPRIO=99` on `user@1001.service` / `user-1001.slice` / `user.slice`, and `CPUWeight=1`, `IOWeight=10`, `Nice=19`, `IOSchedulingClass=idle`, `OOMScoreAdjust=500` on `krpc-ab.service`, `krpc-tune.service`, and `krpc-stab.service`.
  - Updated user services (`jetson-rtmp-stream.service` `Nice=-15`, `jetson-opencr-telemetry.service` `Nice=-10`, `jetson-face-recog.service` `Nice=-5`) and [`jetson-rtmp-stream.sh`](../jetson/scripts/jetson-rtmp-stream.sh) so `arecord` runs under `SCHED_RR 50` (`chrt -r 50`) + realtime I/O (`ionice -c1 -n0`) and `ffmpeg` runs at `NI=-15` + `ionice -c1 -n2`.
  - Reversed `/home/atom/krpc/native/krpc-watchdog.sh` to enforce `NI=-15`/`RR 50`/`ionice -c1` on the camera/telemetry/AI stack and `NI=19`/`ionice -c3` on `krpc-ab.service` processes.
