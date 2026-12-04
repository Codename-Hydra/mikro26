# Hardware Pinouts & Peripherals (Raspberry Pi 5)

Board: **Raspberry Pi 5** (`aarch64`, Debian GNU/Linux 13 `trixie`, kernel `6.18.50+rpt-rpi-2712`).

---

## 1. GPIO Wiring Summary

| Peripheral | Signal BCM GPIO | Physical Header Pin | Power Pin | Ground Pin | Kernel / Driver Interface |
|---|---:|---:|---|---|---|
| **DHT11 Temp/Humidity** | `GPIO4` | Pin `7` | `3.3V` (Pin `1`) *(safe for Pi GPIO; 3.3V–5.5V module with 4.7k–10k pull-up)* | `GND` (Pin `9`) | `dtoverlay=dht11,gpiopin=4` → `/sys/bus/iio/devices/iio:device*` |
| **PIR Motion Sensor** | `GPIO17` | Pin `11` | `5V` (Pin `2`/`4`) *(module has 3.3V LDO, outputs 3.3V logic)* | `GND` (Pin `6`) | `python3-gpiod` edge monitor (`/dev/gpiochip0`, bias disabled) |
| **Pan Servo (3-pin)** | `GPIO18` | Pin `12` | External `5V` BEC/PSU recommended *(or Pin `2`/`4` `5V` for small micro-servo)* | Common `GND` (Pin `14` shared with PSU) | `dtoverlay=pwm-pio,gpio=18` → `/sys/class/pwm/pwmchip1/pwm0` (`50 Hz`) |

### Notes
- **DHT11 Power**: Always power the DHT11 data pull-up from **3.3V** on a Raspberry Pi because Pi GPIOs are strictly **3.3V tolerant** (5V logic on `GPIO4` risks damaging the SoC).
- **Servo PWM (`pwm-pio`)**: On Raspberry Pi 5, `GPIO18` uses RP1 PIO PWM via `dtoverlay=pwm-pio,gpio=18` loaded dynamically by [`raspberry-pi/scripts/rpi-servo-api.py`](../raspberry-pi/scripts/rpi-servo-api.py). Pulse period is `20_000_000 ns` (`50 Hz`), duty cycle `500_000 ns` (`0°`) to `2_500_000 ns` (`180°`), releasing `enable=0` `0.75s` after manual moves finish to avoid servo buzz and idle draw.

---

## 2. USB Peripherals

### Logitech Webcam C310 (`046d:081b`)
- **Video**: V4L2 MJPEG `1280x960 @ 30fps`. Resolved via `/dev/v4l/by-id/usb-046d_081b_*-video-index0` (falls back to `/dev/video0`) in [`raspberry-pi/scripts/rpi-rtmp-stream.sh`](../raspberry-pi/scripts/rpi-rtmp-stream.sh) so USB re-enumeration (`/dev/video0` → `/dev/video1`) does not break streaming.
- **Audio**: ALSA `plughw:CARD=U0x46d0x81b,DEV=0` (`aac 128k 44.1kHz stereo` with `highpass=f=100`).

### ROBOTIS OpenCR 1.0 (`0483:5740`)
- **USB Enumeration**: `STMicroelectronics Virtual COM Port`, `Manufacturer: ROBOTIS`, `Product: OpenCR Virtual ComPort in FS Mode`, driver `cdc_acm`.
- **Serial Device**: `/dev/ttyACM0` and persistent path `/dev/serial/by-id/usb-ROBOTIS_OpenCR_Virtual_ComPort_in_FS_Mode_FFFFFFFEFFFF-if00`.
- **Permissions**: User `gabrielseto` belongs to `dialout`; `ModemManager.service` and `brltty.service` are `inactive`; `pyserial 3.5` is installed.
- **ARM64 Programming Caveat**: ROBOTIS's official `package_opencr_index.json` (`1.0.0`–`1.5.3`) only ships `opencr_gcc` and `opencr_tools` (`opencr_ld`) for `i686`/`x86_64`/Windows/macOS (`no arm64/aarch64`). Programming directly from the Pi requires `arduino-cli` (`arm64`) + Debian `gcc-arm-none-eabi` + natively compiled `opencr_ld` from `ROBOTIS-GIT/OpenCR` (`arduino/opencr_develop/opencr_ld`) or `dfu-util`.
