#!/usr/bin/env bash
set -euo pipefail

IFACE="ens3"
TABLE="100"
MARK="0x100"

CIDR=""
for _ in $(seq 1 15); do
    CIDR=$(ip -4 -o addr show dev "$IFACE" scope global | awk '{print $4; exit}')
    [ -n "${CIDR:-}" ] && break
    sleep 1
done

IP="${CIDR%%/*}"
if [ -z "${IP:-}" ]; then
    echo "No IPv4 address on $IFACE" >&2
    exit 1
fi

GW=$(ip -4 route show dev "$IFACE" | awk '/^default via / {print $3; exit}')
if [ -z "${GW:-}" ]; then
    GW=$(ip -4 route show table "$TABLE" dev "$IFACE" | awk '/^default via / {print $3; exit}')
fi
if [ -z "${GW:-}" ]; then
    GW="10.126.37.1"
fi

SUBNET=$(ip -4 route show dev "$IFACE" proto kernel scope link | awk '{print $1; exit}')
if [ -z "${SUBNET:-}" ]; then
    SUBNET="10.126.37.0/24"
fi

ip -4 route replace "$SUBNET" dev "$IFACE" scope link src "$IP" table "$TABLE"
ip -4 route replace default via "$GW" dev "$IFACE" table "$TABLE"

if id -u cloudflared >/dev/null 2>&1; then
    CF_UID=$(id -u cloudflared)
    if ! ip -4 rule show priority 99 | grep -q "uidrange ${CF_UID}-${CF_UID} lookup ${TABLE}"; then
        while ip -4 rule del priority 99 2>/dev/null; do :; done
        ip -4 rule add uidrange "${CF_UID}-${CF_UID}" lookup "$TABLE" priority 99
    fi
fi

if ! ip -4 rule show priority 100 | grep -q "from ${IP} lookup ${TABLE}"; then
    while ip -4 rule del priority 100 2>/dev/null; do :; done
    ip -4 rule add from "${IP}/32" lookup "$TABLE" priority 100
fi

if ! ip -4 rule show priority 101 | grep -q "fwmark ${MARK} lookup ${TABLE}"; then
    while ip -4 rule del priority 101 2>/dev/null; do :; done
    ip -4 rule add fwmark "$MARK" lookup "$TABLE" priority 101
fi
