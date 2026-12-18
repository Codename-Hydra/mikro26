#!/usr/bin/env bash
set -euo pipefail

CMD="${1:-}"
ARG="${2:-}"
ARG3="${3:-}"

validate_cn() {
  local cn="$1"
  if [[ ! "$cn" =~ ^[a-z0-9][a-z0-9_-]{1,47}$ ]]; then
    echo "{\"error\":\"Invalid common name\"}" >&2
    exit 1
  fi
  if [[ "$cn" == "server" || "$cn" == "ca" ]]; then
    echo "{\"error\":\"Reserved common name\"}" >&2
    exit 1
  fi
}

mgmt_cmd() {
  local mcmd="$1"
  python3 - "$mcmd" <<'PY'
import socket, sys, time

cmd = sys.argv[1]
with open("/etc/openvpn/server/mgmt.pass", "r") as f:
    pw = f.read().strip()

s = socket.create_connection(("127.0.0.1", 7505), timeout=3.0)
s.settimeout(2.0)

def read_until(markers):
    buf = b""
    start = time.time()
    while time.time() - start < 3.0:
        try:
            chunk = s.recv(4096)
            if not chunk:
                break
            buf += chunk
            text = buf.decode(errors="replace")
            if any(m in text for m in markers):
                return text
        except socket.timeout:
            break
    return buf.decode(errors="replace")

banner = read_until(["ENTER PASSWORD:", ">INFO:"])
if "ENTER PASSWORD:" in banner:
    s.sendall((pw + "\n").encode())
    auth = read_until(["SUCCESS:", "ERROR:"])
    if "ERROR:" in auth:
        raise RuntimeError("Management auth failed")

s.sendall((cmd + "\n").encode())
if cmd.startswith("status"):
    out = read_until(["END\r\n", "END\n"])
else:
    out = read_until(["SUCCESS:", "ERROR:"])
try:
    s.sendall(b"quit\n")
except Exception:
    pass
s.close()
print(out, end="")
PY
}

parse_clients_json() {
  python3 - <<'PY'
import json, os, csv

raw = os.environ.get("RAW_STATUS", "")
routing_owner = {}
for line in raw.splitlines():
    line = line.strip()
    if line.startswith("ROUTING_TABLE,"):
        row = next(csv.reader([line]))
        if len(row) >= 3:
            vip = row[1].strip()
            rcn = row[2].strip()
            if vip and rcn:
                routing_owner.setdefault(vip, set()).add(rcn)

clients = []
for line in raw.splitlines():
    line = line.strip()
    if line.startswith("CLIENT_LIST,"):
        row = next(csv.reader([line]))
        if len(row) >= 13:
            cn = row[1].strip()
            vip = row[3].strip()
            if vip and vip in routing_owner and routing_owner[vip] != {cn}:
                continue
            clients.append({
                "commonName": cn,
                "realAddress": row[2],
                "virtualAddress": vip,
                "bytesReceived": int(row[5] or 0),
                "bytesSent": int(row[6] or 0),
                "connectedSince": row[7],
                "connectedSinceTs": int(row[8] or 0),
                "cipher": row[12] if len(row) > 12 else ""
            })
print(json.dumps({"clients": clients}))
PY
}

run_zt_probe() {
  local probe_mode="$1"
  ZT_NETS=$(zerotier-cli listnetworks -j 2>/dev/null || echo "[]")
  export ZT_NETS PROBE_MODE="$probe_mode"
  if [[ "$probe_mode" == "exit" ]]; then
    DNSMASQ_STATE=$(systemctl is-active dnsmasq || true)
    CF_STATE=$(systemctl is-active cloudflared || true)
    export DNSMASQ_STATE CF_STATE
  fi
  python3 - <<'EPROBE'
import ipaddress, json, os, re, subprocess

probe_mode = os.environ.get("PROBE_MODE", "exit")
try:
    zt_nets = json.loads(os.environ.get("ZT_NETS", "[]"))
except Exception:
    zt_nets = []

exit_gw = None
exit_iface = None
fallback_iface = None
for n in zt_nets:
    if not isinstance(n, dict):
        continue
    iface = str(n.get("portDeviceName") or "").strip()
    valid_iface = iface if (iface and re.match(r"^[A-Za-z0-9_.-]+$", iface)) else None
    if valid_iface and not fallback_iface:
        fallback_iface = valid_iface
    if not n.get("allowDefault"):
        continue
    if valid_iface and not exit_iface:
        exit_iface = valid_iface
    for r in n.get("routes", []) or []:
        if isinstance(r, dict) and r.get("target") == "0.0.0.0/0" and r.get("via"):
            candidate_ip = str(r["via"]).strip()
            try:
                ip_obj = ipaddress.ip_address(candidate_ip)
                if ip_obj.version == 4:
                    exit_gw = candidate_ip
                    if valid_iface:
                        exit_iface = valid_iface
                    break
            except ValueError:
                continue
    if exit_gw:
        break

if probe_mode == "raspi":
    if not exit_gw:
        exit_gw = os.environ.get("RASPI_HOST", "192.168.194.50").strip() or "192.168.194.50"
    if not exit_iface:
        exit_iface = fallback_iface

reachable = False
latency_ms = None
error_msg = None
if exit_gw:
    cmd = ["ping", "-n"]
    if probe_mode == "raspi":
        cmd.extend(["-c", "2", "-i", "0.2", "-W", "1"])
    else:
        cmd.extend(["-c", "1", "-W", "1"])
    if exit_iface:
        cmd.extend(["-I", exit_iface])
    cmd.append(exit_gw)
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, timeout=4)
        if proc.returncode == 0:
            reachable = True
            avg_match = re.search(r"(?:rtt|round-trip)\s+min/avg/max(?:/[a-z]+)?\s*=\s*[0-9.]+/([0-9.]+)/", proc.stdout)
            if avg_match:
                latency_ms = round(float(avg_match.group(1)), 1)
            else:
                m = re.search(r"time=([0-9.]+)\s*ms", proc.stdout)
                if m:
                    latency_ms = round(float(m.group(1)), 1)
        else:
            stderr_clean = (proc.stderr or proc.stdout or "").strip().splitlines()
            error_msg = (stderr_clean[-1] if stderr_clean else "ICMP timeout")[:160]
    except subprocess.TimeoutExpired:
        reachable = False
        error_msg = "ICMP probe timed out"
    except Exception as exc:
        reachable = False
        error_msg = str(exc)[:160]
else:
    error_msg = "No target gateway configured"

if probe_mode == "raspi":
    print(json.dumps({
        "targetIp": exit_gw,
        "interface": exit_iface,
        "reachable": reachable,
        "latencyMs": latency_ms,
        "error": error_msg,
    }))
else:
    dnsmasq_state = (os.environ.get("DNSMASQ_STATE") or "unknown").strip() or "unknown"
    cf_state = (os.environ.get("CF_STATE") or "unknown").strip() or "unknown"
    print(json.dumps({
        "exitGatewayIp": exit_gw,
        "exitInterface": exit_iface,
        "exitNodeReachable": reachable,
        "exitNodeLatencyMs": latency_ms,
        "dnsmasqService": dnsmasq_state,
        "cloudflaredService": cf_state,
    }))
EPROBE
}

case "$CMD" in
  create)
    validate_cn "$ARG"
    if [[ "$ARG" == "client1" ]]; then
      echo "{\"error\":\"Reserved common name\"}" >&2
      exit 1
    fi
    exec 200>/run/lock/vpn-easyrsa.lock
    flock -x 200
    cd /etc/openvpn/easy-rsa
    if [[ -e "pki/issued/${ARG}.crt" ]]; then
      echo "{\"error\":\"Certificate already exists\"}" >&2
      exit 1
    fi
    ./easyrsa --batch build-client-full "$ARG" nopass >/dev/null 2>&1
    SERIAL=$(openssl x509 -in "pki/issued/${ARG}.crt" -noout -serial | cut -d= -f2)
    CA_PEM=$(cat /etc/openvpn/server/ca.crt)
    CERT_PEM=$(openssl x509 -in "pki/issued/${ARG}.crt")
    KEY_PEM=$(cat "pki/private/${ARG}.key")
    TC_PEM=$(cat /etc/openvpn/server/tc.key)
    export ARG SERIAL CA_PEM CERT_PEM KEY_PEM TC_PEM
    python3 - <<'PY'
import json, os
cn = os.environ["ARG"]
ovpn = "\n".join([
    "client",
    "dev tun",
    "proto udp",
    "remote 203.145.34.189 1194",
    "resolv-retry infinite",
    "nobind",
    "persist-key",
    "persist-tun",
    "remote-cert-tls server",
    "auth SHA256",
    "data-ciphers AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305",
    "mssfix 1360",
    "verb 3",
    "<ca>",
    os.environ["CA_PEM"].strip(),
    "</ca>",
    "<cert>",
    os.environ["CERT_PEM"].strip(),
    "</cert>",
    "<key>",
    os.environ["KEY_PEM"].strip(),
    "</key>",
    "<tls-crypt>",
    os.environ["TC_PEM"].strip(),
    "</tls-crypt>",
    ""
])
print(json.dumps({"commonName": cn, "serial": os.environ["SERIAL"], "ovpn": ovpn}))
PY
    ;;
  revoke)
    validate_cn "$ARG"
    exec 200>/run/lock/vpn-easyrsa.lock
    flock -x 200
    cd /etc/openvpn/easy-rsa
    if [[ -e "pki/issued/${ARG}.crt" ]]; then
      ./easyrsa --batch revoke "$ARG" >/dev/null 2>&1 || true
    fi
    ./easyrsa --batch gen-crl >/dev/null 2>&1
    install -m 0644 -o root -g root /etc/openvpn/easy-rsa/pki/crl.pem /etc/openvpn/server/crl.pem
    mgmt_cmd "kill ${ARG}" >/dev/null 2>&1 || true
    python3 -c "import json, sys; print(json.dumps({\"ok\": True, \"commonName\": sys.argv[1]}))" "$ARG"
    ;;
  kick)
    validate_cn "$ARG"
    OUT=$(mgmt_cmd "kill ${ARG}" 2>&1 || true)
    python3 -c "import json, sys; print(json.dumps({\"ok\": True, \"commonName\": sys.argv[1], \"output\": sys.argv[2].strip()}))" "$ARG" "$OUT"
    ;;
  clients)
    RAW_STATUS=$(mgmt_cmd "status 2" 2>/dev/null || cat /run/openvpn-server/status-server.log 2>/dev/null || true)
    export RAW_STATUS
    parse_clients_json
    ;;
  dns-read)
    if [[ ! "$ARG" =~ ^[0-9]{1,24}$ || ! "$ARG3" =~ ^[0-9]{1,18}$ ]]; then
      echo "{\"error\":\"Invalid dns-read cursor\"}" >&2
      exit 1
    fi
    python3 - "$ARG" "$ARG3" <<'PY'
import datetime, json, os, re, sys

LOG_PATH = "/var/log/dnsmasq-vpn.log"
LINE_RE = re.compile(
    r"^([A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2})\s+dnsmasq\[\d+\]:\s+\d+\s+(10\.8\.0\.\d+)/\d+\s+query\[([^\]]+)\]\s+(\S+)\s+from\s+(10\.8\.0\.\d+)$"
)

prev_inode = sys.argv[1]
prev_offset = int(sys.argv[2])

if not os.path.exists(LOG_PATH):
    print(json.dumps({"inode": "0", "offset": 0, "hasMore": False, "entries": []}))
    sys.exit(0)

st = os.stat(LOG_PATH)
cur_inode = str(st.st_ino)
cur_size = st.st_size

offset = prev_offset if (cur_inode == prev_inode and cur_size >= prev_offset) else 0
if offset >= cur_size:
    print(json.dumps({"inode": cur_inode, "offset": cur_size, "hasMore": False, "entries": []}))
    sys.exit(0)

with open(LOG_PATH, "rb") as f:
    f.seek(offset)
    chunk = f.read(262144)

last_nl = chunk.rfind(b"\n")
if last_nl == -1:
    print(json.dumps({"inode": cur_inode, "offset": offset, "hasMore": False, "entries": []}))
    sys.exit(0)

complete = chunk[:last_nl + 1]
new_offset = offset + len(complete)
has_more = new_offset < cur_size

now_utc = datetime.datetime.now(datetime.timezone.utc)
cur_year = now_utc.year
entries = []

for raw_line in complete.decode("utf-8", errors="replace").splitlines():
    m = LINE_RE.match(raw_line.strip())
    if not m:
        continue
    ts_str, ip1, qtype, domain, ip2 = m.groups()
    if ip1 != ip2:
        continue
    try:
        last_octet = int(ip1.rsplit(".", 1)[1])
    except ValueError:
        continue
    if last_octet < 2 or last_octet > 254:
        continue
    norm_ts = " ".join(ts_str.split())
    try:
        dt = datetime.datetime.strptime(f"{cur_year} {norm_ts}", "%Y %b %d %H:%M:%S")
        dt = dt.replace(tzinfo=datetime.timezone.utc)
        if dt > now_utc + datetime.timedelta(days=1):
            dt = dt.replace(year=cur_year - 1)
    except ValueError:
        continue
    clean_domain = domain.rstrip(".").lower()
    if not clean_domain:
        continue
    entries.append({
        "ts": dt.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "clientIp": ip1,
        "qtype": qtype.upper(),
        "domain": clean_domain[:253],
    })

print(json.dumps({"inode": cur_inode, "offset": new_offset, "hasMore": has_more, "entries": entries}))
PY
    ;;
  exit-probe)
    run_zt_probe "exit"
    ;;
  raspi-probe)
    run_zt_probe "raspi"
    ;;
  status)
    OVPN_STATE=$(systemctl is-active openvpn-server@server || true)
    ZT_STATE=$(systemctl is-active zerotier-one || true)
    RAW_STATUS=$(mgmt_cmd "status 2" 2>/dev/null || cat /run/openvpn-server/status-server.log 2>/dev/null || true)
    ZT_NETS=$(zerotier-cli listnetworks -j 2>/dev/null || echo "[]")
    export OVPN_STATE ZT_STATE RAW_STATUS ZT_NETS
    CLIENTS_JSON=$(parse_clients_json)
    export CLIENTS_JSON
    python3 - <<'PY'
import json, os

clients_obj = json.loads(os.environ.get("CLIENTS_JSON", '{"clients":[]}'))
try:
    zt_nets = json.loads(os.environ.get("ZT_NETS", "[]"))
except Exception:
    zt_nets = []

print(json.dumps({
    "openvpnService": os.environ.get("OVPN_STATE", "unknown"),
    "zerotierService": os.environ.get("ZT_STATE", "unknown"),
    "zerotierNetworks": [
        {
            "id": n.get("id"),
            "name": n.get("name"),
            "status": n.get("status"),
            "allowDefault": n.get("allowDefault"),
            "assignedAddresses": n.get("assignedAddresses", []),
            "portDeviceName": n.get("portDeviceName"),
        }
        for n in zt_nets
    ],
    "clients": clients_obj.get("clients", [])
}))
PY
    ;;
  cctv-summary)
    if [[ -n "$ARG" && ! "$ARG" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      echo "{\"error\":\"Invalid date\"}" >&2
      exit 1
    fi
    if [[ -n "$ARG" ]]; then
      exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py summary --date "$ARG"
    fi
    exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py summary
    ;;
  cctv-status)
    exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py status
    ;;
  cctv-list)
    if [[ -n "$ARG" && ! "$ARG" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
      echo "{\"error\":\"Invalid date\"}" >&2
      exit 1
    fi
    if [[ -n "$ARG" ]]; then
      exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py list --date "$ARG"
    fi
    exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py list
    ;;
  cctv-presign)
    if [[ ! "$ARG" =~ ^recordings/[0-9A-Za-z._/-]+\.mp4$ ]] || [[ "$ARG" == *".."* ]]; then
      echo "{\"error\":\"Invalid key\"}" >&2
      exit 1
    fi
    exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py presign "$ARG"
    ;;
  cctv-servo-status)
    exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py servo-status
    ;;
  cctv-servo-move)
    if [[ ! "$ARG" =~ ^(left|right|center|set|patrol_on|patrol_off)$ ]]; then
      echo "{\"error\":\"Invalid servo action\"}" >&2
      exit 1
    fi
    if [[ -n "$ARG3" && ! "$ARG3" =~ ^[0-9]{1,3}$ ]]; then
      echo "{\"error\":\"Invalid servo value\"}" >&2
      exit 1
    fi
    if [[ -n "$ARG3" ]]; then
      exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py servo-move "$ARG" "$ARG3"
    fi
    exec /usr/bin/python3 /usr/local/sbin/cctv-s3.py servo-move "$ARG"
    ;;
  *)
    echo "{\"error\":\"Unknown command\"}" >&2
    exit 1
    ;;
esac
