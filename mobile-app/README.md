# Mikro26 CCTV Android App (React Native / Expo)

Dedicated Android client for **RUANG KERJA HUMANOID** CCTV live viewing, continuous multi-clip archive playback, date/time jump navigation, and GPIO18 pan servo Left/Right/Patrol control.

## Features
- **Live CCTV Feed**: Native `expo-video` HLS playback (`/api/admin/cctv/live/index.m3u8`) with audio mute toggle, fullscreen support, live status indicator, and reconnect button.
- **Pan Servo Control (GPIO18)**: Tactile **Left (`◀`)**, **Center (`90°`)**, and **Right (`▶`)** buttons, `5° / 15° / 30°` step sizes, quick presets (`0°`, `45°`, `90°`, `135°`, `180°`), live angle bar, and **Patrol Mode (`0° ↔ 180°`)** toggle. A compact Left / Angle / Right strip stays accessible in Archive mode as well.
- **Continuous Archive Playback**: Chronological playback across 5-minute Backblaze B2 MP4 clips (`playToEnd` auto-advances seamlessly to the next clip when `Continuous` is enabled), Prev/Next clip controls, and `1× / 1.5× / 2×` playback speed.
- **Date & Time Jump**: Native Android Date & Time pickers (`YYYY-MM-DD`, 24-hour `HH:MM`) plus quick chips (`Today`, `Yesterday`, `-15 min`, `-1 hr`, `-3 hr`, `-6 hr`) that automatically query the overlapping UTC bucket prefixes, locate the matching clip, and seek to the exact offset inside that recording.
- **Authentication**: Automatic OpenVPN tunnel login (`/api/auth/vpn-auto`) or Chrome Custom Tabs Google Sign-In (`@student.ub.ac.id` via `/mobile-auth`), persisted securely with `expo-secure-store`.

## Running on Android

### Option A: Expo Go (Directly from Termux or PC)
```bash
cd mobile-app
npm install
npx expo start --tunnel
```
Scan the QR code (or open the `exp://...` URL) with **Expo Go** on Android.

### Option B: Build Standalone Android APK (EAS / Prebuild)
```bash
npx eas build --platform android --profile preview
```
Or generate the native Android project locally with `npx expo prebuild --platform android`.
