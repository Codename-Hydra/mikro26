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
            └── Jetson OpenCR Servo Bridge (`http://192.168.1.122:8765`, OpenCR Pin 9)

Jetson Orin Nano (`192.168.1.122`, user `usr1`)
  ├── `/dev/ttyACM0` (R/W `115200` 8N1) -> `jetson-opencr-telemetry.service`
  │     ├── Inbound `env`/`pir` -> `POST /api/telemetry/ingest`
  │     └── `:8765` Servo HTTP API -> Outbound `SERVO:SET:<deg>`/`SERVO:OFF` (OpenCR Pin 9)
  └── `/dev/shm/jetson-cam-latest.jpg` (2 fps pre-OSD FFmpeg tee)
        -> `jetson-face-recog.service` (SCRFD + ArcFace ONNX CUDA GPU)
        -> `GET /api/faces/sync` & `POST /api/faces/ingest` (Bearer auth)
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
| `audit_logs` | Logins, rejected attempts, whitelist changes, servo movements, and face curation actions |
| `face_people` | Unique named people (`name`, `note`, weighted `centroid`, adaptive `match_threshold`, manual `threshold_override`, `cover_sample_id`) |
| `face_groups` | Jetson-grouped visitor clusters (`display_number`, `status` `unidentified`/`identified`/`dismissed`, `centroid`) |
| `face_samples` | 512-d ArcFace embeddings, `det_score`, `match_cosine`, `match_confidence`, `quality_score`, `source` (`camera` / `admin_upload`), JPEG filename (`/var/lib/mnm-faces`) |
| `face_sightings` | Presence timeline (`first_seen_at`, `last_seen_at`, `frame_count`, avg/peak detection & match confidence) |
| `face_negative_examples` | Admin-rejected face embeddings ("doesn't belong here") used for hard-negative suppression and threshold calibration |
| `face_false_positives` | Admin-discarded non-face detections (`embedding`, `bbox_norm`) suppressed by Jetson |
| `face_sync_meta` | Monotonic model `version` counter, `last_jetson_heartbeat_at`, auto-registered `jetson_infer_url`, and cached `model_spec_json` |
| `face_model_snapshots` | Historical model checkpoints per `sync_version` (`people_count`, `active_sample_count`, `verified_sample_count`, `avg_intra_cosine`, `avg_inter_cosine`, `min_inter_margin`, `loocv_accuracy`) |

---

## 4. OpenCR Serial Telemetry Collector (Jetson Orin)

Connected USB device: **ROBOTIS OpenCR Virtual ComPort** (`0483:5740`, `FFFFFFFEFFFF`, driver `cdc_acm`) mapped at `/dev/ttyACM0` and `/dev/serial/by-id/usb-ROBOTIS_OpenCR_Virtual_ComPort_in_FS_Mode_FFFFFFFEFFFF-if00`.

Permissions rule: [`jetson/udev/99-opencr.rules`](../jetson/udev/99-opencr.rules) installed at `/etc/udev/rules.d/99-opencr.rules` with `usr1` and `atom` added to `dialout`.

Expected CRLF JSON lines at `115200` baud:

```json
{"type":"env","ts_ms":366008,"dht":{"ok":true,"temp_c":28.5,"humidity_pct":60.0,"status":"OK"},"ldr":{"ok":true,"raw":3319,"voltage":2.67,"light_pct":18.9}}
{"type":"pir","ts_ms":368967,"motion":true,"raw":1}
```

Collector + Servo Bridge service ([`jetson/scripts/jetson-opencr-telemetry.py`](../jetson/scripts/jetson-opencr-telemetry.py), unit [`jetson/systemd/jetson-opencr-telemetry.service`](../jetson/systemd/jetson-opencr-telemetry.service)):
- Opens `/dev/ttyACM0` read-write at `115200` baud (`8N1`) so telemetry reads and servo writes share the single USB CDC serial device without port contention.
- Throttles `env` readings to 1 sample per `5s` (`ENV_MIN_INTERVAL_SEC=5`).
- Queues `pir` motion events without throttling and flushes immediately (`FLUSH_INTERVAL_SEC=5` max delay).
- Buffers up to `2000` events in memory with exponential HTTP retry backoff (`2s`–`30s`) on transient network blips.
- Hosts the authenticated Servo HTTP API (`:8765`, `GET /status`, `POST /move`) sending `SERVO:SET:<0..180>` and `SERVO:OFF` lines to OpenCR Pin `9`.

---

## 5. Portal Features & Endpoints

- **Camera, Archives & Control** (`/api/cctv`, `/api/cctv/live/[[...slug]]`, `/api/cctv/recordings/stream`, `/api/cctv/servo`): Live HLS stream, B2 archived MP4 streaming with Range seeking, and OpenCR Pin `9` pan servo manual + patrol controls.
- **Environment Dashboard** (`/api/environment?range=15m|1h|6h|24h|7d|30d`, optional `grid=1m|5m|15m|30m|1h|6h|1d` & `tzOffsetMin`, and `?format=csv`): Live KPI cards (Temperature, Humidity, Ambient Light %, PIR triggers), ECharts split/combined time-series graphs via `@cloudflare/kumo` `TimeseriesChart`, selectable-duration **Grid Heatmap** mode (period average for Temperature, Humidity, and Light %; total motion trigger count per period for PIR), PIR motion log with duration calculation, recent reading table, and CSV export.
- **Telemetry Ingest** (`POST /api/telemetry/ingest`): Bearer-token authenticated endpoint using `TELEMETRY_INGEST_TOKEN`.
- **People & Sightings (`GET /api/faces/sightings`, `GET /api/faces/samples/[id]/image`):** Available to all whitelisted `@student.ub.ac.id` users. Displays both named people and unidentified visitor groups (`Unidentified #N`) with snapshots, presence badges, duration, **Detection Confidence (`Det %`)**, and **Classification Confidence (`Match %`)**.
- **Admin Face Management & Continuous Learning (`/api/admin/faces/**`):**
  - View unidentified face groups with lowest-confidence outlier crops highlighted and AI merge suggestions surfaced automatically.
  - Review Jetson's auto-classified crops for named people in the **Verify Classified** queue or **Named People** tab (`action: "verify"` / `"unverify"`, plus one-click bulk verification via `verifyAllUnverified: true` on `PATCH /api/admin/faces/people/[id]`), promoting confirmed crops to 2.5× centroid weight, priority diverse prototypes (up to 16), and eviction protection at the 40-sample cap.
  - Split/remove a misplaced face from a group or person (`action: "split"`), reassign a crop directly between a group or named person and another named person (`action: "move"`, recording a hard negative against the previous identity and a verified prototype on the target), discard false positives (`action: "discard"`), or neutrally delete a crop (`action: "remove"`) to clean gallery clutter and update cover/counts without adding hard negatives, false positives, or bumping `face_sync_meta.version`.
  - Name a group (unique person name independent of portal `users`) or merge into an existing person, retroactively labeling historical sightings.
  - Every admin verification or curation recomputes multi-prototype representations (up to 16 diverse embeddings/person), logs hard negatives (`face_negative_examples`), updates adaptive `match_threshold`, and bumps `face_sync_meta.version` so Jetson hot-reloads within `15s`.
- **Admin AI Model Details (`AI Model` tab, `/api/admin/model/{overview,test,train,actions}`):**
  - **Progression Over Time:** ECharts visualizations of live recognition rate, match/detection confidence, cumulative knowledge-base growth, `face_model_snapshots` version checkpoints, and recent learning audit events.
  - **Test Recognition (`POST /api/admin/model/test`):** Admin sandbox supporting both photo uploads (proxied over ZeroTier/Pi NAT directly to the **Jetson Orin GPU daemon** `POST http://<jetson>:8775/infer` via [`mnm-portal/src/lib/face-infer.ts`](../mnm-portal/src/lib/face-infer.ts)) and direct **512-D ArcFace embedding** paste/JSON upload (`Content-Type: application/json`), rendering bounding boxes, 5 facial landmarks, 112×112 affine-aligned inputs, quality gate checks, top-K cosine rankings, hard-negative vetoes, 64-bin 512-d embedding strips, and 2D PCA coordinates without modifying DB state. The VPS holds no ONNX models or Python ML runtime.
  - **Train Upload (`POST /api/admin/model/train`):** Multi-photo face extraction on the Jetson GPU + face selection to enroll admin-verified crops (`source='admin_upload'`, 2.5× centroid weight) into an existing or newly created person, bumping `face_sync_meta.version` and logging a `face_model_snapshots` checkpoint.
  - **Neural Architecture Explorer:** Interactive end-to-end pipeline diagram, live ONNX graph/layer explorer fetched from the Jetson (`GET http://<jetson>:8775/inspect` for `det_500m.onnx` SCRFD-500M and `w600k_mbf.onnx` ArcFace MobileFaceNet), operator & stage parameter charts, and interactive scoring + `cosineToConfidence()` curve simulator.
  - **Embedding Space & Health Diagnostics:** Interactive 2D PCA cluster plot (samples, prototypes, centroids, unidentified groups, plus tested upload faces), pairwise identity cosine similarity matrix, Leave-One-Out Cross-Validation (LOOCV) confusion matrix + hardest crops gallery, per-person threshold tuning (`threshold_override` via `POST /api/admin/model/actions`), `Recompute All`, and JSON report export.
- **Admin Biometric Capture (`Biometric Capture` tab, `/api/admin/biometric/**`):**
  - Ephemeral, zero-training portrait and 512-D embedding acquisition backed directly by the Jetson Orin GPU daemon (`GET /biometric/current`, `POST /biometric/start`, `GET /biometric/{id}`, `POST /biometric/{id}/stop`, `GET /biometric/{id}/image`, `GET /biometric/{id}/embedding`, `DELETE /biometric/{id}` on `:8775`).
  - Evaluates live camera frames continuously via SCRFD detection & 5-point landmarks across 5 weighted quality factors (`det` 20%, frontal `pose` 25%, `sharpness` 25%, `framing` 15%, `lighting` 15%), pausing normal sighting/sample ingestion while capturing so the subject is never trained into PostgreSQL or face prototypes.
  - Auto-stops once target score stabilizes (`peak_locked`, `target_reached`, or `timeout`), runs `w600k_mbf.onnx` on the locked frame to extract the exact L2-normalized **512-D ArcFace embedding vector** (`mnm-arcface-embedding-v1` JSON for copy or download alongside the `480×600` 4:5 portrait and `1280×720` frame), and automatically purges both the RAM-only JPEG buffers and embedding vector after `10 minutes` (`BIOMETRIC_TTL_SEC=600`, HTTP `410 Gone`) or immediately on `Discard Now`.
- **Service Isolation:** Runs under dedicated user `mnmportal`, database `mnmportal`, Nginx `127.0.0.1:3051`, Next.js `127.0.0.1:3052`, and restricted sudoers [`vps/sudoers/mnm-portal`](../vps/sudoers/mnm-portal) permitting only `vpn-helper.sh cctv-*` commands.

---

## 6. Jetson GPU Face Recognition Daemon

- **Isolated Venv & Models (Sole ONNX Model Host):** `/home/usr1/.local/venvs/face-recog` running `onnxruntime-gpu 1.23.0` (`CUDAExecutionProvider`), `opencv-python-headless`, and `numpy<2` with InsightFace `buffalo_s` ONNX models (`det_500m.onnx` SCRFD 5-point detector + `w600k_mbf.onnx` ArcFace 512-d embedder) under `/home/usr1/.local/share/jetson-face-recog/models`.
- **Authenticated On-Demand GPU HTTP API (`:8775`):** Embedded inside [`jetson/scripts/jetson-face-recog.py`](../jetson/scripts/jetson-face-recog.py) using the same CUDA sessions under a `threading.Lock()` (zero extra GPU memory) and bearer token (`FACE_INGEST_TOKEN` / `TELEMETRY_INGEST_TOKEN`). Exposes `GET /health`, `GET /inspect`, and `POST /infer`, and auto-registers its live LAN URL via `GET /api/faces/sync?infer_url=...`.
- **Frame Input & Servo-Still Motion Gate:** Reads pre-OSD `2 fps` atomic snapshots from `/dev/shm/jetson-cam-latest.jpg` generated via FFmpeg `-filter_complex` in [`jetson/scripts/jetson-rtmp-stream.sh`](../jetson/scripts/jetson-rtmp-stream.sh). Polls `http://127.0.0.1:8765/status` (`inMotion`, `still`, `msSinceLastMotion`) and skips live/biometric frame detection whenever the OpenCR Pin 9 servo is moving or within the `350 ms` (`SERVO_SETTLE_SEC=0.35`) post-motion settle window (also verifying the snapshot `mtime` is newer than settle end) to eliminate motion-blurred detections.
- **Long-Distance Multi-Scale Tiled Detection:** Runs 6-pass `640×640` SCRFD inference on GPU (`~95–105 ms` total): full `1280×720` frame (`0.50×`), two overlapping `720×720` tiles (`0.89×`), and three overlapping `480×480` upper/mid headroom zoom tiles (`1.33×` upscaled), filtering interior seam-clipped boxes before global NMS. Uses `DET_THRESH=0.50`, `MIN_FACE_PX=20`, `INTER_CUBIC` `112×112` ArcFace alignment, quadratic size-scaled Laplacian sharpness threshold (`35.0` at `>=56 px` down to `6.0` floor for distant `20 px` faces), and `PENDING_TTL_SEC=25.0` across patrol stops.
- **Daemon & Unit:** [`jetson/scripts/jetson-face-recog.py`](../jetson/scripts/jetson-face-recog.py) and [`jetson/systemd/jetson-face-recog.service`](../jetson/systemd/jetson-face-recog.service) (`Nice=-5`, `CPUWeight=5000`, `MemoryMax=1500M`).
