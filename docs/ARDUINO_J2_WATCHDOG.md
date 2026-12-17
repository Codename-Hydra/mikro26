# Arduino Uno R3 → Raspberry Pi 5 `J2` Hardware Watchdog

Dedicated external hardware watchdog connecting an **Arduino Uno R3** over USB serial to the **Raspberry Pi 5**, driving an **optocoupler wired across the Pi 5 `J2` power-button header** so the Pi is automatically woken/power-button-pulsed if heartbeats cease.

---

## 1. Hardware Summary

| Component | Details |
|---|---|
| **Microcontroller** | Arduino Uno R3 (`ATmega328P`), USB ID `2341:0043` (`Arduino SA Uno R3 (CDC ACM)`) |
| **USB Serial Number** | `12748509806107396400` |
| **Pi Device Path** | `/dev/ttyACM0` (persistent path `/dev/serial/by-id/usb-Arduino__www.arduino.cc__Arduino_Uno_12748509806107396400-if00`) |
| **Watchdog Output** | Arduino Digital Pin **`D9`** → Optocoupler → Raspberry Pi 5 **`J2`** power button header |
| **Status Indicator** | Arduino Built-in LED **`D13`** (`LED_BUILTIN`): toggles every `1s` on `ALIVE`, flashes at `5 Hz` (`100 ms` toggle) while `D9` is `HIGH` |
| **Serial Link** | `115200` baud, `8N1`, newline (`\n`) framed |

---

## 2. Firmware Logic ([`uno_alive_watchdog.ino`](../arduino/uno_alive_watchdog/uno_alive_watchdog.ino))

### Timing Parameters
| Constant | Value | Purpose |
|---|---:|---|
| `ALIVE_TIMEOUT_MS` | `20000 ms` (`20 s`) | Maximum silence without `"ALIVE"` before triggering |
| `PULSE_DURATION_MS` | `1000 ms` (`1 s`) | Duration `D9` stays `HIGH` to actuate the `J2` optocoupler |
| `PULSE_LED_BLINK_MS` | `100 ms` (`5 Hz`) | `D13` rapid flash half-period during the `1 s` `D9` `HIGH` pulse |
| `COOLDOWN_DURATION_MS` | `60000 ms` (`1 min`) | Post-pulse wait preventing a second `D9` `HIGH` before the Pi finishes booting |
| `EVENT_BROADCAST_INTERVAL_MS` | `15000 ms` (`15 s`) | Interval for re-broadcasting stored EEPROM watchdog events |

### State Machine (`WatchdogState`)
1. **`STATE_MONITORING`**
   - Keeps `D9` strictly `LOW`.
   - Receiving `"ALIVE"` sets `lastAliveMs = now`, `aliveFresh = true`, and toggles `D13`.
   - Rollover-safe timeout check: when `(uint32_t)(now - lastAliveMs) >= 20000UL`, sets `aliveFresh = false` (`aliveFresh` avoids false freshness across 49.7-day `millis()` rollover).
   - If `!aliveFresh`, drives `D9` `HIGH` and `D13` `HIGH`, clears `aliveDuringPulse`, records the event to internal EEPROM, and enters `STATE_PULSE_HIGH` (`WATCHDOG_TRIGGER:PIN9_HIGH_1000MS`).
2. **`STATE_PULSE_HIGH` (`1000 ms`)**
   - Keeps `D9` `HIGH` for the full `1000 ms` while toggling `D13` every `100 ms`.
   - If `"ALIVE"` arrives mid-pulse, marks `aliveDuringPulse = true` (without disrupting the `D13` flash or cutting the `1000 ms` pulse short).
   - At `1000 ms`, drives both `D9` and `D13` `LOW`:
     - If `aliveDuringPulse` is `true`, returns immediately to `STATE_MONITORING` (`WATCHDOG_CHECK_RESUMED`).
     - Otherwise, enters `STATE_COOLDOWN` (`WATCHDOG_COOLDOWN:60S`).
3. **`STATE_COOLDOWN` (`60000 ms`)**
   - Prevents double `HIGH` pulses while the Pi boots after a `J2` actuation.
   - **Immediate Reset on First `ALIVE`:** As soon as the first `"ALIVE"` arrives, transitions immediately back to `STATE_MONITORING` (`ALIVE_RESUMED_COOLDOWN_RESET`) so a subsequent crash only waits `20 s` rather than the remainder of the `1 minute` timer.
   - **Full Expiry:** If `60 s` pass with no `"ALIVE"`, returns to `STATE_MONITORING` (`WATCHDOG_CHECK_RESUMED`), sees `aliveFresh == false`, and triggers another `1000 ms` `D9` pulse + `60 s` cooldown.

---

## 3. Time Sync & EEPROM Event Logging (Surviving Uno DTR Resets)

Opening `/dev/ttyACM0` on Linux (`cdc_acm`) toggles DTR and resets an Arduino Uno R3. Because the Raspberry Pi opens `/dev/ttyACM0` when `rpi-arduino-heartbeat.service` starts after a watchdog-triggered boot, trigger history cannot live only in Arduino SRAM.

1. **Periodic Wall-Clock Sync (`TIME:<unix_epoch>`):**
   - Raspberry Pi 5 keeps wall-clock time continuously via its hardware RTC (`rpi-rtc`) + NTP (`systemd-timesyncd`).
   - [`rpi-arduino-heartbeat.py`](../raspberry-pi/scripts/rpi-arduino-heartbeat.py) sends `TIME:<unix_epoch>\n` (`epoch >= 1700000000`) right after boot settle (`2.0 s`) and every `10.0 s` thereafter.
   - Arduino advances `baseUnixEpoch` in 1-second ticks via `advanceClock(now)` so trigger timestamps stay accurate even after `ALIVE` stops and the Pi hangs/shuts down.
2. **EEPROM Ring Buffer (`EepromStore`):**
   - `MAX_EEPROM_EVENTS = 16` (`16` bytes/record, total `272` bytes starting at EEPROM offset `0`, guarded by magic `0x57444F47` and an FNV-1a checksum).
   - **Zero idle EEPROM wear:** Writes happen **only** inside `recordWatchdogEvent()` at the moment `D9` switches `HIGH`, allocating a monotonically increasing `eventId` (`nextEventId`).
3. **Broadcast (`WD_EVENT:...`) & Deduplication on Pi:**
   - Arduino emits `WD_EVENT:<event_id>:<trigger_epoch>:<uptime_sec>:<time_valid>:<pin>:<pulse_ms>` at trigger time, after `WATCHDOG_READY` on boot, on `GET_EVENTS\n`, and every `15 s`.
   - Pi's `WatchdogEventLogger` keeps a deduplication key:
     - `f"{event_id}:{trigger_epoch}:1"` when `time_valid == 1` (distinguishes events even if EEPROM is erased during a future reflash)
     - `f"{event_id}:{uptime_sec}:0"` when triggered without prior time sync
   - New events are `flush()` + `fsync()`-appended to **`/var/log/rpi-arduino-watchdog.log`** (deliberately excluded from `/etc/logrotate.d/rpi-monitor` so logs are permanent) and atomically persisted (`tmp` + `fsync` + `os.replace`) to **`/var/lib/rpi-monitor/arduino-watchdog-events.json`**. Startup also scans `key=...` lines in `/var/log/rpi-arduino-watchdog.log` as a fallback guard.

---

## 4. Raspberry Pi Service & Flashing Workflow

- **Service**: [`raspberry-pi/systemd/rpi-arduino-heartbeat.service`](../raspberry-pi/systemd/rpi-arduino-heartbeat.service) → `/etc/systemd/system/rpi-arduino-heartbeat.service` (`enabled`, `active`)
- **Script**: [`raspberry-pi/scripts/rpi-arduino-heartbeat.py`](../raspberry-pi/scripts/rpi-arduino-heartbeat.py) → `/usr/local/sbin/rpi-arduino-heartbeat.py`
- **Toolchain on Pi (`aarch64`)**: `arduino-cli` installed at `~/.local/bin/arduino-cli` with platform `arduino:avr:uno` (`1.8.8`), sketch directory `~/Arduino/uno_alive_watchdog`.
- **Re-flashing safely**:
  ```bash
  ~/.local/bin/arduino-cli compile --fqbn arduino:avr:uno ~/Arduino/uno_alive_watchdog
  sudo systemctl stop rpi-arduino-heartbeat.service
  ~/.local/bin/arduino-cli upload -p /dev/ttyACM0 --fqbn arduino:avr:uno ~/Arduino/uno_alive_watchdog
  sudo systemctl start rpi-arduino-heartbeat.service
  sudo journalctl -u rpi-arduino-heartbeat.service -n 20 --no-pager
  ```
  *(Upload finishes within ~3–4 seconds, keeping downtime well below the `20 s` watchdog timeout.)*
