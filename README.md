# Mikro26 — Jetson Orin + Raspberry Pi 5 + VPS VPN, CCTV & Telemetry Infrastructure

End-to-end documentation, system configurations, and source code for the **NVIDIA Jetson Orin Nano Super** camera node, **Raspberry Pi 5** edge gateway, and **VPS** control plane powering:

- **Authenticated Institutional OpenVPN + Web Portal** (`https://vpn1.gabrielseto.dev`, Next.js 16 + PostgreSQL + Firebase + dnsmasq + OpenVPN) routed through ZeroTier to the Raspberry Pi home gateway (`192.168.194.50` / LAN `192.168.1.0/24`), including a user-accessible **Raspi Uptime** statuspage tab (`/uptime`, polled every `10s` into `raspi_uptime_checks`).
- **Microcontroller & Microprocessor Project Portal** (`https://mnm.gabrielseto.dev`, Next.js 16 + PostgreSQL + Firebase whitelist `@student.ub.ac.id`) featuring CCTV live feed, B2 archives, OpenCR Pin 9 pan servo control, OpenCR temperature/humidity/light/PIR charts + grid heatmaps, and Jetson GPU edge face recognition with continuous admin feedback learning.
- **Live CCTV Streaming & 3-Day Cloud Archival** (`FFmpeg` `1280x720@15` + timestamp/`RUANG KERJA HUMANOID` OSD on **Jetson Orin** → Raspberry Pi LAN `:1935` NAT forwarder → `MediaMTX` RTMP/HLS on VPS → 5-minute MP4 segments archived to **Backblaze B2** `cctv-humanoid` with 72h retention).
- **Motorized Pan Servo Control & Patrol Mode** (OpenCR Pin `9` `TIM9_CH2` `50 Hz` PWM driven via `jetson-opencr-telemetry.py` `:8765` HTTP bridge over shared `/dev/ttyACM0`, smooth `20°/s` manual motion, automated `0° ↔ 180°` patrol with 1s pauses at `0°, 30°, 60°, 90°, 120°, 150°, 180°`).
- **Hardware Sensors & Forensics** (`DHT11` temperature/humidity on `GPIO4`, `PIR` motion on `GPIO17` legacy Pi logs + active OpenCR sensors, power/thermal/link interruption logging).
- **Arduino Uno `J2` Hardware Watchdog** (USB CDC `/dev/ttyACM0` @ `115200` baud on Pi: `rpi-arduino-heartbeat.service` sends `ALIVE` every `1s` + UTC `TIME` sync every `10s`; Uno pulses `D9` optocoupler across Pi `J2` header for `1s` after `20s` silence with `60s` boot cooldown, storing events in EEPROM for deduplicated logging to `/var/log/rpi-arduino-watchdog.log`).
- **Self-Hosted RustDesk** (`hbbs` + `hbbr` server + Wayland headless `rustdesk` desktop target on Pi, accessible over OpenVPN).
- **ROBOTIS OpenCR 1.0 USB Telemetry & Servo** (`/dev/ttyACM0` on Jetson Orin, `0483:5740` @ `115200` baud bidirectional USB CDC streaming DHT11, LDR, PIR, and mini servo commands via `jetson-opencr-telemetry.service`).

---

## System Topology

```mermaid
flowchart LR
    Client["OpenVPN Client (10.8.0.x)"] -->|UDP :1194| VPS["VPS (ens3 / tun0 10.8.0.1)"]
    Client -->|HTTPS / Cloudflared HTTP2| CF["Cloudflare Tunnel -> nginx -> Next.js :3001"]
    VPS -->|ZeroTier 192.168.194.124 -> .50| Pi["Raspberry Pi 5 (eth0 192.168.1.107)"]
    Pi -->|NAT / eth0| LAN["Pi Local LAN (192.168.1.0/24)"]
    Jetson["Jetson Orin Nano (192.168.1.122 DHCP)"] -->|RTMP :1935/cctv via Pi DNAT| Pi
    Pi -->|ZeroTier MASQUERADE :1935| MTX["MediaMTX on VPS (:8888 HLS + 5m MP4)"]
    MTX -->|5m upload + 72h prune| B2["Backblaze B2 (cctv-humanoid)"]
    VPS -->|ZeroTier via Pi :8765 Bearer Auth| Servo["jetson-opencr-telemetry.py -> OpenCR Pin 9"]
```

---

## Repository Structure

| Path | Contents |
|---|---|
| [`arduino/`](arduino/) | Arduino Uno R3 `J2` hardware watchdog firmware ([`uno_alive_watchdog.ino`](arduino/uno_alive_watchdog/uno_alive_watchdog.ino)) with `20s` `ALIVE` timeout, `1s` `D9` optocoupler pulse + `5Hz` `D13` flash, `60s` resettable cooldown, `TIME:` sync, and EEPROM event ring buffer |
| [`docs/ARDUINO_J2_WATCHDOG.md`](docs/ARDUINO_J2_WATCHDOG.md) | Arduino Uno → Pi 5 `J2` optocoupler watchdog wiring, serial protocol, EEPROM persistence across DTR resets, permanent deduplicated logging, and flashing steps |
| [`docs/HARDWARE_PINOUTS.md`](docs/HARDWARE_PINOUTS.md) | Raspberry Pi 5 GPIO pinouts (`DHT11`, `PIR`, `Servo`), Arduino Uno R3 `J2` watchdog, USB webcam (Jetson Orin), OpenCR 1.0 USB status & ARM64 toolchain notes |
| [`docs/NETWORK_AND_VPN.md`](docs/NETWORK_AND_VPN.md) | OpenVPN, ZeroTier exit & Pi LAN `192.168.1.0/24` routing, Pi `:1935` RTMP NAT forwarding, VPS policy routing (`table 100`), Cloudflared, and self-hosted RustDesk |
| [`docs/CCTV_AND_STORAGE.md`](docs/CCTV_AND_STORAGE.md) | Jetson Orin FFmpeg RTMP stream + OSD (and legacy Pi streamer), MediaMTX, Backblaze B2 S3 archival, Servo HTTP API + Patrol Mode, Superadmin web UI |
| [`docs/INCIDENTS_AND_FIXES.md`](docs/INCIDENTS_AND_FIXES.md) | Root-cause analysis & fixes for Bad Gateway, browser freeze, CAT 6 1Gbps flap, ZeroTier asymmetric UDP loss, `/dev/video1` reconnect, Pi power loss, and Jetson stream freeze |
| [`docs/MNM_PORTAL.md`](docs/MNM_PORTAL.md) | `mnm.gabrielseto.dev` portal architecture, whitelist auth, PostgreSQL schema, and OpenCR telemetry pipeline |
| [`docs/PRESENTATION_SCRIPT_OPENCR.md`](docs/PRESENTATION_SCRIPT_OPENCR.md) | 5-speaker Indonesian video presentation & live hardware demo script (OpenCR sensors, Pin 9 mini servo, Jetson bridge, Web UI) |
| [`jetson/`](jetson/) | Jetson Orin Nano streaming script (`jetson-rtmp-stream.sh`), OpenCR telemetry collector (`jetson-opencr-telemetry.py`), udev rules, and `systemd --user` units |
| [`mnm-portal/`](mnm-portal/) | Microcontroller & Microprocessor Project Next.js 16 portal (`/opt/mnm-portal`) + PostgreSQL `schema.sql` (`npm` / `.env` / secrets excluded) |
| [`mobile-app/`](mobile-app/) | Android React Native (Expo) app for CCTV live feed, continuous archive playback, date/time jump, and OpenCR Pin 9 Left/Right/Patrol pan controls |
| [`opencr/`](opencr/) | ROBOTIS OpenCR 1.0 Arduino firmware ([`dht11_opencr.ino`](opencr/dht11_opencr/dht11_opencr.ino)) reading DHT11 (`pin 4`), LDR (`A0`), edge-polled PIR (`pin 10`), and driving 3-pin mini servo (`pin 9`) over shared 115200 baud USB CDC |
| [`raspberry-pi/`](raspberry-pi/) | Production Python/Bash scripts (`/usr/local/sbin/*`), systemd units, `sysctl`, firewall (`rules.v4` incl. LAN `:1935` DNAT), `logrotate`, and `/boot/firmware/config.txt` |
| [`report/`](report/) | Final report LaTeX source ([`laporan_ta_mnm.tex`](report/laporan_ta_mnm.tex)) and compiled PDF ([`laporan_ta_mnm.pdf`](report/laporan_ta_mnm.pdf)), including the explanation video link ([Google Drive](https://drive.google.com/drive/folders/18Kz47NuKlL6433hytdvzzQcITw_Tbg2o?usp=sharing)) |
| [`vps/`](vps/) | Production VPS scripts (`cctv-s3.py`, `vpn-helper.sh`, routing scripts), systemd units/timers, `mediamtx.yml`, sanitized `nginx`/`openvpn`/`dnsmasq` configs, and `.env` templates |
| [`web-portal/`](web-portal/) | Next.js 16 TypeScript web portal (`/opt/vpn-portal`) source code + PostgreSQL `schema.sql` (`npm` / `.env` / secrets excluded) |

---

## Security Note
All secrets, private keys, certificates, OpenVPN PKI materials, API tokens, database credentials, Backblaze B2 keys, Firebase service accounts, and YouTube stream keys are **excluded or redacted** (`<REDACTED>` / `*.env.example`).
