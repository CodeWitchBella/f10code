# F10 STUN server

`stun:stun.f10code.app:443` is the default STUN server of [end-to-end encrypted remote access](../user/remote-access-encrypted.md#stun-server) (`DEFAULT_RTC_STUN_URL` in [`rtc.ts`](../../packages/contracts/src/rtc.ts)). Every F10 environment with encrypted connections on, and every device dialing one, asks it for its public address once per connection attempt. It runs outside this repo; this is its configuration.

What it may and may not do follows from the user doc's promise: it answers STUN Binding requests and nothing else. No TURN, so no relay, no credentials and nothing to abuse as a proxy. No logs: requests carry the public IP addresses of environments and devices and their timing, and nothing else may keep them.

UDP 443 rather than 3478: networks that only let web traffic out more often pass UDP 443 (QUIC) than 3478. A Binding response is about the size of its request (40 B for 28 B), so answering anyone without auth amplifies nothing worth abusing.

## Configuration

coturn 4.18.0 or later (every published advisory is fixed from 4.18.0), from the official image pinned by digest: the image is not signed, so the digest is its only integrity check. Update the digest deliberately, on a coturn release.

`/etc/coturn/turnserver.conf`:

```ini
# TURN requests are ignored: no allocations, no relay.
stun-only
no-auth
listening-port=443
# Browsers and Pion use STUN over UDP only.
no-tcp
no-tls
fingerprint
no-stdout-log
# Without simple-log coturn appends a date to log-file and opens a real file.
simple-log
log-file=/dev/null
```

```sh
podman run -d --name stun --network host --restart unless-stopped \
  -v /etc/coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro,Z \
  docker.io/coturn/coturn:4.19.2@sha256:ccdbc51e6f072130b0fc9eebda21f8d026d0a25581746c52557e887818011a3f \
  -c /etc/coturn/turnserver.conf
```

- **Host networking is required.** Port publishing in rootless podman and Docker forwards through a proxy that rewrites the source address, so the server would report its gateway as everyone's public address.
- **Port 443 as `nobody`** (the image's user) needs `net.ipv4.ip_unprivileged_port_start=443` on the host, or listen on 3478 and redirect UDP 443 to it in nftables. Passing `-c` replaces the image's default command, which would otherwise look up the external IP through public DNS resolvers.
- **Firewall:** allow inbound UDP 443 only (and UDP 3478 if redirected). Nothing else listens.

## Checking it

`podman logs stun` stays empty, and `podman exec stun ls /var/log /var/tmp /tmp` shows no coturn log. A Binding request from anywhere gets a success response naming the sender's public address, for example from a browser console:

```js
const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:stun.f10code.app:443" }] });
pc.onicecandidate = (e) => e.candidate?.type === "srflx" && console.log(e.candidate.address);
pc.createDataChannel("x");
await pc.setLocalDescription(await pc.createOffer());
```

If it is down, environments still answer within their 1.2 s STUN timeout with host candidates only, so connections that don't need NAT traversal keep working.
