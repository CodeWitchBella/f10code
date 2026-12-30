# F10 STUN server

`stun:stun.f10code.app:443` is the default STUN server of [end-to-end encrypted remote access](../user/remote-access-encrypted.md#stun-server) (`DEFAULT_RTC_STUN_URL` in [`rtc.ts`](../../packages/contracts/src/rtc.ts)). Every F10 environment with encrypted connections on, and every device dialing one, asks it for its public address each time it sets up a connection (twice when a device re-dials with an answer's new STUN server). It runs outside this repo; this is its configuration.

What it may and may not do follows from the user doc's promise: it answers STUN Binding requests and nothing else. No TURN, so no relay, no credentials and nothing to abuse as a proxy. No logs: requests carry the public IP addresses of environments and devices and their timing, and nothing else may keep them.

UDP 443 rather than 3478: networks that only let web traffic out more often pass UDP 443 (QUIC) than 3478. With this configuration coturn 4.19.2 answers the smallest Binding request, 20 B with no attributes, with 40 B: XOR-MAPPED-ADDRESS and FINGERPRINT (48 B over IPv6), at most 2.4 times its size, so answering anyone without auth amplifies nothing worth abusing.

## Configuration

coturn 4.18.0 or later (every published advisory is fixed from 4.18.0), from the official image pinned by digest: the image is not signed, so the digest is its only integrity check. Update the digest deliberately, on a coturn release.

`/etc/coturn/turnserver.conf`:

```ini
# TURN requests are ignored: no allocations, no relay.
stun-only
no-auth
# Clients reach it on UDP 443 through the redirect below.
listening-port=3478
# Browsers and Pion use STUN over UDP only.
no-tcp
no-tls
# No admin console (coturn already skips it without cli-password; this makes it explicit).
no-cli
fingerprint
no-stdout-log
# Without simple-log coturn appends a date to log-file and opens a real file.
simple-log
log-file=/dev/null
```

```ini
# /etc/containers/systemd/stun.container (rootful Quadlet: starts at boot, restarts on failure)
[Container]
ContainerName=stun
Image=docker.io/coturn/coturn:4.19.2@sha256:ccdbc51e6f072130b0fc9eebda21f8d026d0a25581746c52557e887818011a3f
Network=host
Volume=/etc/coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro,z
Exec=-c /etc/coturn/turnserver.conf

[Service]
Restart=always

[Install]
WantedBy=multi-user.target
```

Then `systemctl daemon-reload && systemctl start stun`.

UDP 443 reaches it through an nftables redirect, `/etc/nftables/stun.nft`:

```nft
table inet stun {
	chain prerouting {
		type nat hook prerouting priority dstnat; policy accept;
		udp dport 443 redirect to :3478
	}
}
```

Add `include "/etc/nftables/stun.nft"` to `/etc/sysconfig/nftables.conf` (Fedora, RHEL) or `/etc/nftables.conf` (Debian, Ubuntu), then `systemctl enable --now nftables`. Under firewalld, use `firewall-cmd --permanent --add-forward-port=port=443:proto=udp:toport=3478 && firewall-cmd --reload` instead.

- **`:z`** relabels only that file, with SELinux's shared container label, so other services can still read it; `:Z` would make it private to this one container.
- **Host networking is required.** Port publishing in rootless podman and Docker forwards through a proxy that rewrites the source address, so the server would report its gateway as everyone's public address.
- **The redirect, not port 443 directly:** the image runs as `nobody`, which can't bind 443. Lowering `net.ipv4.ip_unprivileged_port_start` would also work, but with host networking it applies to the whole host, letting any local user bind 443–1023.
- **`-c`** replaces the image's default command, which would otherwise look up the external IP through public DNS resolvers.
- **Firewall:** allow inbound UDP 443 and 3478 (the redirect happens before the input chain, so that sees 3478). coturn listens on UDP 3478 only.

## Checking it

`ss -lunpt | grep turnserver` lists UDP 3478 sockets only, no TCP. `podman logs stun` stays empty, and `podman exec stun ls /var/log /var/tmp /tmp` shows no coturn log. A Binding request from anywhere gets a success response naming the sender's public address, for example from a browser console:

```js
const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.f10code.app:443" }] });
pc.onicecandidate = (e) => e.candidate?.type === "srflx" && console.log(e.candidate.address);
pc.createDataChannel("x");
await pc.setLocalDescription(await pc.createOffer());
```

If it is down, environments still answer within their 1.2 s STUN timeout with host candidates only, so connections that don't need NAT traversal keep working.
