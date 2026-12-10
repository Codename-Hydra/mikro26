# Microcontroller & Microprocessor Project Portal (`mnm.gabrielseto.dev`)

Dedicated Next.js 16 + PostgreSQL 17 + Firebase + Cloudflare Kumo portal isolated from the VPN portal (`vpn1.gabrielseto.dev`), providing CCTV viewing/archival, pan servo control, and real-time OpenCR environmental telemetry.

---

## 1. Architecture

```text
Internet / Student Browser
  -> Cloudflare Tunnel (`mnm.gabrielseto.dev` -> http://localhost:3051)
  -> Nginx (`127.0.0.1:3051`, `proxy_buffering off` on `/api/cctv`)
  -> Next.js 16 (`mnm-portal.service`, user `mnmportal`, `127.0.0.1:3052`)
       ├── Firebase Google Auth (`gabrielseto-956`, `@student.ub.ac.id`)
       ├── PostgreSQL (`mnmportal` DB: whitelist, users, env_readings, pir_events, audit_logs)
       ├── MediaMTX HLS Proxy (`http://127.0.0.1:8888/cctv`)
       └── Sudo Wrapper (`/usr/local/sbin/vpn-helper.sh cctv-*`)
            ├── Backblaze B2 (`cctv-humanoid` 5-min faststart MP4s)
            └── Raspberry Pi Servo API (ZeroTier `:8765`, GPIO18)

Jetson Orin Nano (`192.168.1.122`, user `usr1`)
  -> `/dev/ttyACM0` (ROBOTIS OpenCR `0483:5740` @ `115200` 8N1)
  -> `jetson-opencr-telemetry.service` (`/home/usr1/.local/bin/jetson-opencr-telemetry.py`)
  -> HTTPS `POST https://mnm.gabrielseto.dev/api/telemetry/ingest` (Bearer token)
```

---

## 2. Authentication & Whitelist Authorization

- **Institution Domain:** `@student.ub.ac.id` (`ALLOWED_INSTITUTION_DOMAIN=student.ub.ac.id`, verified via Firebase Auth ID token + Google sign-in provider check).
- **Primary Administrator:** `gabrielseto@student.ub.ac.id` (`ADMIN_EMAIL`), automatically seeded into `allowed_emails` with `role = 'admin'` and protected from removal.
- **No Invite Codes:** Access is controlled exclusively by the `allowed_emails` whitelist table in PostgreSQL.
  - Non-whitelisted `@student.ub.ac.id` users receive HTTP `403` (`NOT_WHITELISTED`) during login.
  - Removing a user from the whitelist revokes subsequent session lookups immediately (`findUserById` joins `allowed_emails`).
- **Admin UI (`/dashboard` → Whitelist Management):** Admins can add/promote `@student.ub.ac.id` emails, attach optional notes, remove access, and view the audit log.

---

## 3. PostgreSQL Database (`mnmportal`)

Schema source: [`mnm-portal/schema.sql`](../mnm-portal/schema.sql) and runtime initialization in [`mnm-portal/src/lib/db.ts`](../mnm-portal/src/lib/db.ts).

| Table | Purpose |
|---|---|
| `allowed_emails` | Email whitelist (`email`, `role` `user`/`admin`, `note`, `added_by_email`, `created_at`) |
| `users` | Authenticated Google accounts (`firebase_uid`, `email`, `domain`, `full_name`, `photo_url`, `role`, `last_login_at`) |
| `env_readings` | Time-series DHT (`temp_c`, `humidity_pct`, `dht_ok`, `dht_status`) and LDR (`light_pct`, `ldr_voltage`, `ldr_raw`, `ldr_ok`) samples |
| `pir_events` | Edge-triggered PIR motion state transitions (`motion`, `raw`, `device_ts_ms`, `recorded_at`) |
| `audit_logs` | Logins, rejected attempts, whitelist changes, and servo movements |

---

## 4. OpenCR Serial Telemetry Collector (Jetson Orin)

Connected USB device: **ROBOTIS OpenCR Virtual ComPort** (`0483:5740`, `FFFFFFFEFFFF`, driver `cdc_acm`) mapped at `/dev/ttyACM0` and `/dev/serial/by-id/usb-ROBOTIS_OpenCR_Virtual_ComPort_in_FS_Mode_FFFFFFFEFFFF-if00`.

Permissions rule: [`jetson/udev/99-opencr.rules`](../jetson/udev/99-opencr.rules) installed at `/etc/udev/rules.d/99-opencr.rules` with `usr1` and `atom` added to `dialout`.

Expected CRLF JSON lines at `115200` baud:

```json
{"type":"env","ts_ms":366008,"dht":{"ok":true,"temp_c":28.5,"humidity_pct":60.0,"status":"OK"},"ldr":{"ok":true,"raw":3319,"voltage":2.67,"light_pct":18.9}}
{"type":"pir","ts_ms":368967,"motion":true,"raw":1}
```

Collector service ([`jetson/scripts/jetson-opencr-telemetry.py`](../jetson/scripts/jetson-opencr-telemetry.py), unit [`jetson/systemd/jetson-opencr-telemetry.service`](../jetson/systemd/jetson-opencr-telemetry.service)):
- Throttles `env` readings to 1 sample per `5s` (`ENV_MIN_INTERVAL_SEC=5`).
- Queues `pir` motion events without throttling and flushes immediately (`FLUSH_INTERVAL_SEC=5` max delay).
- Buffers up to `2000` events in memory with exponential HTTP retry backoff (`2s`–`30s`) on transient network blips.

---

## 5. Portal Features & Endpoints

- **Camera, Archives & Control** (`/api/cctv`, `/api/cctv/live/[[...slug]]`, `/api/cctv/recordings/stream`, `/api/cctv/servo`): Live HLS stream, B2 archived MP4 streaming with Range seeking, and GPIO18 pan servo manual + patrol controls.
- **Environment Dashboard** (`/api/environment?range=15m|1h|6h|24h|7d|30d`, optional `grid=1m|5m|15m|30m|1h|6h|1d` & `tzOffsetMin`, and `?format=csv`): Live KPI cards (Temperature, Humidity, Ambient Light %, PIR triggers), ECharts split/combined time-series graphs via `@cloudflare/kumo` `TimeseriesChart`, selectable-duration **Grid Heatmap** mode (period average for Temperature, Humidity, and Light %; total motion trigger count per period for PIR), PIR motion log with duration calculation, recent reading table, and CSV export.
- **Telemetry Ingest** (`POST /api/telemetry/ingest`): Bearer-token authenticated endpoint using `TELEMETRY_INGEST_TOKEN`.
- **Service Isolation:** Runs under dedicated user `mnmportal`, database `mnmportal`, Nginx `127.0.0.1:3051`, Next.js `127.0.0.1:3052`, and restricted sudoers [`vps/sudoers/mnm-portal`](../vps/sudoers/mnm-portal) permitting only `vpn-helper.sh cctv-*` commands.
