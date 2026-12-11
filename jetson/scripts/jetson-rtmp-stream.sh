#!/usr/bin/env bash
set -euo pipefail

mkdir -p "$HOME/.local/state"
LOCK_FILE="$HOME/.local/state/jetson-rtmp.lock"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "[jetson-rtmp] already running" >&2
  exit 0
fi

FFMPEG_BIN="$HOME/.local/bin/ffmpeg"
ALSA_CARD_ID="U0x46d0x81b"
ALSA_DEV="hw:CARD=${ALSA_CARD_ID},DEV=0"
FONT_FILE="/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"
RTMP_HOST="192.168.1.107"
RTMP_PORT="1935"
RTMP_URL="rtmp://${RTMP_HOST}:${RTMP_PORT}/cctv"

resolve_video_dev() {
  local cand
  for cand in /dev/v4l/by-id/usb-046d_081b_*-video-index0 /dev/video0; do
    if [[ -c "$cand" ]]; then
      readlink -f "$cand"
      return 0
    fi
  done
  return 1
}

release_user_pulse() {
  if [[ -S "/run/user/$(id -u)/pulse/native" ]]; then
    XDG_RUNTIME_DIR="/run/user/$(id -u)" systemctl --user stop pulseaudio.socket pulseaudio.service >/dev/null 2>&1 || true
    sleep 0.5
  fi
}

FRAME_TEE_PATH="/dev/shm/jetson-cam-latest.jpg"

FILTER_GRAPH="\
[0:v]setpts=PTS-STARTPTS,format=yuv420p,split=2[v_rtmp_in][v_ai_in];\
[v_rtmp_in]\
drawtext=fontfile=${FONT_FILE}:text='%{localtime\:%Y-%m-%d %T}':x=24:y=24:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8,\
drawtext=fontfile=${FONT_FILE}:text='RUANG KERJA HUMANOID':x=w-tw-24:y=h-th-24:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8[v_rtmp];\
[v_ai_in]fps=2,format=yuvj420p[v_ai]"

STOP=0
trap 'STOP=1' TERM INT

while (( STOP == 0 )); do
  VIDEO_DEV=$(resolve_video_dev || true)
  if [[ -z "$VIDEO_DEV" || ! -c "$VIDEO_DEV" ]] \
    || ! grep -q "$ALSA_CARD_ID" /proc/asound/cards 2>/dev/null \
    || ! python3 -c "import socket; s=socket.create_connection(('${RTMP_HOST}', ${RTMP_PORT}), 2); s.close()" >/dev/null 2>&1; then
    echo "[jetson-rtmp] waiting for camera/audio/rtmp prereqs..." >&2
    sleep 3
    continue
  fi

  release_user_pulse
  rm -f "$FRAME_TEE_PATH"
  echo "[jetson-rtmp] $(date -Iseconds) starting stream from ${VIDEO_DEV} (1280x720@15, NI=$(ps -o ni= -p $$ | tr -d ' ')) -> ${RTMP_URL} + ${FRAME_TEE_PATH}"
  set +e
  arecord -D "$ALSA_DEV" -q -f S16_LE -c 1 -r 48000 -B 2000000 -F 100000 -t raw - \
    | "$FFMPEG_BIN" -y -hide_banner -loglevel warning -stats -stats_period 60 \
      -use_wallclock_as_timestamps 1 -f v4l2 -input_format mjpeg -video_size 1280x720 -framerate 15 -i "$VIDEO_DEV" \
      -use_wallclock_as_timestamps 1 -f s16le -ar 48000 -ac 1 -i pipe:0 \
      -filter_complex "$FILTER_GRAPH" \
      -map "[v_rtmp]" -map 1:a \
      -af "asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo,highpass=f=100,aresample=async=1000" \
      -c:v libx264 -preset ultrafast -tune zerolatency -threads 4 \
      -b:v 2500k -maxrate 2500k -bufsize 5000k \
      -g 30 -keyint_min 30 -sc_threshold 0 \
      -c:a aac -b:a 128k -ar 44100 -ac 2 \
      -thread_queue_size 512 -tcp_nodelay 1 -f flv "$RTMP_URL" \
      -map "[v_ai]" -an -c:v mjpeg -q:v 3 -f image2 -update 1 -atomic_writing 1 "$FRAME_TEE_PATH"
  rc=$?
  set -e
  echo "[jetson-rtmp] $(date -Iseconds) pipeline exited with rc=${rc}, restarting in 3s..." >&2
  (( STOP == 0 )) && sleep 3
done
