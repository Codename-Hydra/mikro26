# Networking, VPN, Routing & Remote Desktop

## 1. Addressing Overview

| Host / Interface | Address | Purpose |
|---|---|---|
| **VPS `ens3`** | `10.126.37.250/24` (NAT `203.145.34.189`) | Public OpenVPN (`udp/1194`), SSH, Cloudflare Tunnel outbound |
| **VPS `tun0`** | `10.8.0.1/24` (`10.8.0.0/24`) | OpenVPN client subnet |
| **VPS `zt5bh3ajqi`** | `192.168.194.124/24` | ZeroTier interface (`nwid 65228d8d6d3dab65`) |
| **Pi `zt5bh3ajqi`** | `192.168.194.50/24` | ZeroTier exit node, LAN `:1935` RTMP NAT forwarder & Servo API peer |
| **Pi `eth0`** | `192.168.1.107/24` | Raspberry Pi LAN (`192.168.1.0/24`, gateway `192.168.1.1`) |
| **Jetson Orin (`atom-desktop`)** | `192.168.1.122/24` *(DHCP; previously `.152`, MAC `48:b0:2d:eb:f3:f3`)* | USB CCTV streamer (`usr1`) pushing RTMP to `192.168.1.107:1935/cctv` |

---

## 2. VPS Policy Routing, Pi RTMP NAT Forwarding & OpenVPN Exit Path

- **Pi LAN → VPS RTMP Forwarding ([`raspberry-pi/firewall/rules.v4`](../raspberry-pi/firewall/rules.v4))**:
  - Because the Jetson Orin is on the local LAN (`192.168.1.0/24`) without ZeroTier, the Pi forwards LAN TCP `:1935` traffic addressed to `192.168.1.107:1935` directly to VPS MediaMTX (`192.168.194.124:1935`) via `PREROUTING DNAT`, `FORWARD ACCEPT`, and `POSTROUTING MASQUERADE` on `zt5bh3ajqi` (persisted via `iptables-persistent`).

- **VPS Policy Routing ([`vps/scripts/setup-ens3-policy-route.sh`](../vps/scripts/setup-ens3-policy-route.sh))**:
  - `table 100` pins replies from `10.126.37.250`, inbound `ens3` connections (`CONNMARK 0x100`), and `cloudflared` (`uid 993`) to `ens3` (`10.126.37.1`) so ZeroTier's `0.0.0.0/1` + `128.0.0.0/1` default routes do not break incoming VPS SSH, OpenVPN UDP replies, or Cloudflare Tunnel traffic.
- **OpenVPN Server ([`vps/openvpn/server.conf`](../vps/openvpn/server.conf))**:
  - Pushes full tunnel (`push "redirect-gateway def1 bypass-dhcp"`), explicit Pi LAN route (`push "route 192.168.1.0 255.255.255.0"`), VPN DNS (`push "dhcp-option DNS 10.8.0.1"` via `dnsmasq`), and `push "block-ipv6"`.
  - Connects client access directly through `tun0 → zt5bh3ajqi → Pi → eth0`, NATed cleanly at both hops (`10.8.0.0/24 MASQUERADE` on VPS `zt+`, `192.168.194.0/24 MASQUERADE` on Pi `eth0`) so LAN devices on `192.168.1.0/24` require zero static router configuration.
- **Persistent VPS → Pi LAN Route ([`vps/systemd/pi-lan-route.service`](../vps/systemd/pi-lan-route.service))**:
  - Runs [`vps/scripts/ensure-pi-lan-route.sh`](../vps/scripts/ensure-pi-lan-route.sh) after `zerotier-one.service` to maintain `192.168.1.0/24 via 192.168.194.50 dev zt5bh3ajqi metric 100` independently of ZeroTier default-route toggles.

---

## 3. Cloudflare Tunnel & Web Portal Stack

- Public URL: `https://vpn1.gabrielseto.dev` → `cloudflared` (`--protocol http2` in [`vps/systemd/cloudflared.service.d/protocol.conf`](../vps/systemd/cloudflared.service.d/protocol.conf)) → `nginx` (`127.0.0.1:3000` in [`vps/nginx/vpn-portal.conf`](../vps/nginx/vpn-portal.conf)) → Next.js (`127.0.0.1:3001` via [`vps/systemd/vpn-portal.service`](../vps/systemd/vpn-portal.service)).
- VPN-internal portal listeners also run on `10.8.0.1:443` and `10.8.0.1:8080` (setting `X-Vpn-Tunnel-Ip` and `X-Vpn-Internal-Secret` for VPN-bridge auto-login).

---

## 4. Self-Hosted RustDesk (on Raspberry Pi)

Both **RustDesk Server (`1.1.16` ARM64)** and **RustDesk Desktop Client (`1.5.3` ARM64)** run on the Pi (`192.168.1.107`), accessible over OpenVPN (`10.8.0.0/24 → 192.168.1.0/24`):

- **Server Units**:
  - `rustdesk-hbbs.service` (`override.conf`: `/usr/bin/hbbs -r 192.168.1.107 -k _`) — TCP `21115, 21116, 21118`, UDP `21116`.
  - `rustdesk-hbbr.service` (`override.conf`: `/usr/bin/hbbr -k _`) — TCP `21117, 21119`.
- **Target Desktop (`rustdesk.service`)**:
  - Runs inside active `gabrielseto` `labwc` Wayland session (`NOOP-1` headless virtual output).
  - Configured with custom ID/Relay Server `192.168.1.107` and matching server public key (`id_ed25519.pub`).
  - **Headless Wayland Fix ([`raspberry-pi/config/xdg-desktop-portal-wlr.conf`](../raspberry-pi/config/xdg-desktop-portal-wlr.conf))**: `chooser_type=none` and `max_fps=30` prevents `xdg-desktop-portal-wlr` from blocking remote connections with an interactive `slurp` output chooser popup.
