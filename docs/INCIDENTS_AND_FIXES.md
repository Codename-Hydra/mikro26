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
