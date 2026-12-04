#!/usr/bin/env bash
set -euo pipefail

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

VIDEO_DEV=""
ALSA_CARD_ID="U0x46d0x81b"
ALSA_DEV="plughw:CARD=${ALSA_CARD_ID},DEV=0"
TELEMETRY_FILE="/run/rpi-stream/telemetry.txt"
FONT_FILE="/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf"
RTMP_HOST="192.168.194.124"
RTMP_PORT="1935"
RTMP_URL="rtmp://${RTMP_HOST}:${RTMP_PORT}/cctv"

wait_for_prereqs() {
  local tries=0
  local max_tries=60
  while (( tries < max_tries )); do
    VIDEO_DEV=$(resolve_video_dev || true)
    if [[ -n "$VIDEO_DEV" && -c "$VIDEO_DEV" ]] \
      && grep -q "$ALSA_CARD_ID" /proc/asound/cards 2>/dev/null \
      && [[ -s "$TELEMETRY_FILE" ]] \
      && python3 -c "import socket; s=socket.create_connection(('${RTMP_HOST}', ${RTMP_PORT}), 2); s.close()" >/dev/null 2>&1; then
      return 0
    fi
    tries=$((tries + 1))
    sleep 2
  done
  echo "[rpi-rtmp-stream] prerequisites not ready after $((max_tries * 2))s" >&2
  return 1
}

wait_for_prereqs

FILTER_GRAPH="\
[0:v]format=yuv420p,split=4[main][tl_src][br_src][bl_src]; \
[tl_src]crop=380:48:24:24,format=gray,split=2[tl_mask_in][tl_luma_in]; \
[tl_mask_in]lut=y=0,drawtext=fontfile=${FONT_FILE}:text='%{localtime\:%Y-%m-%d %T}':x=8:y=10:fontsize=28:fontcolor=white[tl_alpha]; \
[tl_luma_in]boxblur=4:1,format=yuv420p,lut=y='if(gt(val,128),16,235)':u=128:v=128[tl_bw]; \
[tl_bw][tl_alpha]alphamerge[tl_osd]; \
[br_src]crop=376:48:880:888,format=gray,split=2[br_mask_in][br_luma_in]; \
[br_mask_in]lut=y=0,drawtext=fontfile=${FONT_FILE}:text='RUANG KERJA HUMANOID':x=24:y=10:fontsize=28:fontcolor=white[br_alpha]; \
[br_luma_in]boxblur=4:1,format=yuv420p,lut=y='if(gt(val,128),16,235)':u=128:v=128[br_bw]; \
[br_bw][br_alpha]alphamerge[br_osd]; \
[bl_src]crop=380:268:24:668,format=gray,split=2[bl_mask_in][bl_luma_in]; \
[bl_mask_in]lut=y=0,drawtext=fontfile=${FONT_FILE}:textfile=${TELEMETRY_FILE}:reload=30:expansion=none:x=8:y=8:fontsize=22:line_spacing=6:fontcolor=white[bl_alpha]; \
[bl_luma_in]boxblur=4:1,format=yuv420p,lut=y='if(gt(val,128),16,235)':u=128:v=128[bl_bw]; \
[bl_bw][bl_alpha]alphamerge[bl_osd]; \
[main][tl_osd]overlay=24:24[v_tmp1]; \
[v_tmp1][br_osd]overlay=880:888[v_tmp2]; \
[v_tmp2][bl_osd]overlay=24:668[vout]"

exec ffmpeg -hide_banner -loglevel warning -stats -stats_period 60 \
  -thread_queue_size 1024 -f v4l2 -input_format mjpeg -video_size 1280x960 -framerate 30 -i "$VIDEO_DEV" \
  -thread_queue_size 1024 -f alsa -i "$ALSA_DEV" \
  -filter_complex "$FILTER_GRAPH" \
  -map "[vout]" -map 1:a \
  -af "highpass=f=100,aresample=async=1000" \
  -c:v libx264 -preset ultrafast -tune zerolatency \
  -b:v 3500k -maxrate 3500k -bufsize 7000k \
  -g 60 -keyint_min 60 -sc_threshold 0 \
  -c:a aac -b:a 128k -ar 44100 -ac 2 \
  -f flv "$RTMP_URL"
