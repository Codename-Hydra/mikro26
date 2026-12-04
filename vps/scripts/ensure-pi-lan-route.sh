#!/usr/bin/env bash
set -euo pipefail

for _ in $(seq 1 30); do
  if ip -4 addr show dev zt5bh3ajqi 2>/dev/null | grep -q "192.168.194."; then
    ip route replace 192.168.1.0/24 via 192.168.194.50 dev zt5bh3ajqi metric 100
    exit 0
  fi
  sleep 1
done

echo "zt5bh3ajqi did not get 192.168.194.x within 30s" >&2
exit 1
