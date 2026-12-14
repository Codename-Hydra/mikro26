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
FIFO_PATH="/dev/shm/jetson-audio.pcm"
STALE_FRAME_MAX_SEC=20
STARTUP_GRACE_SEC=25
MAX_FFMPEG_RSS_KB=524288

FILTER_GRAPH="\
[0:v]setpts=PTS-STARTPTS,format=yuv420p,split=2[v_rtmp_in][v_ai_in];\
[v_rtmp_in]\
drawtext=fontfile=${FONT_FILE}:text='%{localtime\:%Y-%m-%d %T}':x=24:y=24:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8,\
drawtext=fontfile=${FONT_FILE}:text='RUANG KERJA HUMANOID':x=w-tw-24:y=h-th-24:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.55:boxborderw=8[v_rtmp];\
[v_ai_in]fps=2,format=yuvj420p[v_ai]"

ARECORD_PID=""
FFMPEG_PID=""
WATCHDOG_PID=""

kill_graceful() {
  local pid="${1:-}"
  [[ -n "$pid" ]] || return 0
  kill -0 "$pid" 2>/dev/null || return 0
  kill -TERM "$pid" 2>/dev/null || true
  local tries=0
  while (( tries < 20 )) && kill -0 "$pid" 2>/dev/null; do
    sleep 0.1
    tries=$((tries + 1))
  done
  kill -KILL "$pid" 2>/dev/null || true
}

cleanup_pipeline() {
  if [[ -n "$WATCHDOG_PID" ]]; then
    kill -TERM "$WATCHDOG_PID" 2>/dev/null || true
    kill_graceful "$WATCHDOG_PID"
    wait "$WATCHDOG_PID" 2>/dev/null || true
    WATCHDOG_PID=""
  fi
  if [[ -n "$FFMPEG_PID" ]]; then
    kill_graceful "$FFMPEG_PID"
    wait "$FFMPEG_PID" 2>/dev/null || true
    FFMPEG_PID=""
  fi
  if [[ -n "$ARECORD_PID" ]]; then
    kill_graceful "$ARECORD_PID"
    wait "$ARECORD_PID" 2>/dev/null || true
    ARECORD_PID=""
  fi
  rm -f "$FIFO_PATH"
}

STOP=0
trap 'STOP=1; cleanup_pipeline' TERM INT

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
  rm -f "$FRAME_TEE_PATH" "$FIFO_PATH"
  mkfifo -m 600 "$FIFO_PATH"
  # Ensure self & helper audio/video processes run at max allowed priority (configured via system slice/watchdog)
  renice -n -15 -p $$ >/dev/null 2>&1 || true

  ARECORD_PREFIX=()
  if chrt -r 50 true >/dev/null 2>&1; then
    ARECORD_PREFIX+=(chrt -r 50)
  fi
  if ionice -c1 -n0 true >/dev/null 2>&1; then
    ARECORD_PREFIX+=(ionice -c1 -n0)
  elif ionice -c2 -n0 true >/dev/null 2>&1; then
    ARECORD_PREFIX+=(ionice -c2 -n0)
  fi

  FFMPEG_PREFIX=()
  if ionice -c1 -n2 true >/dev/null 2>&1; then
    FFMPEG_PREFIX+=(ionice -c1 -n2)
  elif ionice -c2 -n0 true >/dev/null 2>&1; then
    FFMPEG_PREFIX+=(ionice -c2 -n0)
  fi

  echo "[jetson-rtmp] $(date -Iseconds) starting stream from ${VIDEO_DEV} (1280x720@15, NI=$(ps -o ni= -p $$ | tr -d ' '), audio=${ARECORD_PREFIX[*]:-default}) -> ${RTMP_URL} + ${FRAME_TEE_PATH}"
  set +e
  "${ARECORD_PREFIX[@]}" arecord -D "$ALSA_DEV" -q --fatal-errors -f S16_LE -c 1 -r 48000 -B 2000000 -F 20000 -t raw - > "$FIFO_PATH" &
  ARECORD_PID=$!

  "${FFMPEG_PREFIX[@]}" "$FFMPEG_BIN" -y -hide_banner -loglevel warning -stats -stats_period 60 \
    -use_wallclock_as_timestamps 1 -f v4l2 -input_format mjpeg -video_size 1280x720 -framerate 15 -i "$VIDEO_DEV" \
    -f s16le -ar 48000 -ac 1 -i "$FIFO_PATH" \
    -filter_complex "$FILTER_GRAPH" \
    -map "[v_rtmp]" -map 1:a \
    -af "aformat=channel_layouts=stereo,highpass=f=100" \
    -c:v libx264 -preset ultrafast -tune zerolatency -threads 4 \
    -b:v 2500k -maxrate 2500k -bufsize 5000k \
    -g 30 -keyint_min 30 -sc_threshold 0 \
    -c:a aac -b:a 128k -ar 44100 -ac 2 \
    -max_muxing_queue_size 1024 -thread_queue_size 512 -tcp_nodelay 1 -f flv "$RTMP_URL" \
    -map "[v_ai]" -an -c:v mjpeg -q:v 3 -f image2 -update 1 -atomic_writing 1 "$FRAME_TEE_PATH" &
  FFMPEG_PID=$!

  (
    start_ts=$(date +%s)
    while kill -0 "$FFMPEG_PID" 2>/dev/null; do
      sleep 5
      kill -0 "$FFMPEG_PID" 2>/dev/null || break

      if ! kill -0 "$ARECORD_PID" 2>/dev/null; then
        sleep 2
        if kill -0 "$FFMPEG_PID" 2>/dev/null; then
          echo "[jetson-rtmp] $(date -Iseconds) watchdog: arecord exited (likely ALSA overrun), stopping ffmpeg for clean restart" >&2
          kill_graceful "$FFMPEG_PID"
        fi
        break
      fi

      now_ts=$(date +%s)
      elapsed=$(( now_ts - start_ts ))
      if (( elapsed >= STARTUP_GRACE_SEC )); then
        if [[ ! -f "$FRAME_TEE_PATH" ]]; then
          echo "[jetson-rtmp] $(date -Iseconds) watchdog: frame tee stale (missing after ${elapsed}s), restarting pipeline" >&2
          kill_graceful "$FFMPEG_PID"
          kill_graceful "$ARECORD_PID"
          break
        fi
        mtime=$(stat -c %Y "$FRAME_TEE_PATH" 2>/dev/null || echo 0)
        age=$(( now_ts - mtime ))
        if (( age >= STALE_FRAME_MAX_SEC )); then
          echo "[jetson-rtmp] $(date -Iseconds) watchdog: frame tee stale (${age}s >= ${STALE_FRAME_MAX_SEC}s), restarting pipeline" >&2
          kill_graceful "$FFMPEG_PID"
          kill_graceful "$ARECORD_PID"
          break
        fi
      fi

      rss_kb=$(awk '/^VmRSS:/ {print $2; exit}' "/proc/${FFMPEG_PID}/status" 2>/dev/null || echo 0)
      if [[ -n "$rss_kb" && "$rss_kb" =~ ^[0-9]+$ ]] && (( rss_kb > MAX_FFMPEG_RSS_KB )); then
        rss_mb=$(( rss_kb / 1024 ))
        echo "[jetson-rtmp] $(date -Iseconds) watchdog: ffmpeg RSS ${rss_mb}MB > 512MB, restarting pipeline" >&2
        kill_graceful "$FFMPEG_PID"
        kill_graceful "$ARECORD_PID"
        break
      fi
    done
  ) &
  WATCHDOG_PID=$!

  wait "$FFMPEG_PID"
  rc=$?
  FFMPEG_PID=""
  cleanup_pipeline
  set -e
  echo "[jetson-rtmp] $(date -Iseconds) pipeline exited with rc=${rc}, restarting in 3s..." >&2
  (( STOP == 0 )) && sleep 3
done
