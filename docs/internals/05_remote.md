# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket, or over a WebRTC data
channel on the [end-to-end encrypted route](#end-to-end-encrypted-route). Direct access, Tailscale,
SSH, and RTC change how the client reaches the server; they do not introduce a different execution
model. This fork has no hosted relay or tunnel (upstream's T3 Connect is removed), so every route is
one the client reaches itself.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## End-to-end encrypted route

An RTC route carries the app's `/ws` session over a WebRTC data channel signaled through an
operator-hosted ntfy server. The wire format is
[`packages/shared/src/rtc/protocol.ts`](../../packages/shared/src/rtc/protocol.ts) and the
environment side is [`RtcSignaling`](../../apps/server/src/rtc/RtcSignaling.ts).

- **Only the environment and paired devices are trusted.** ntfy, a future TURN server, and the
  network are not: every signaling body is signed and HPKE-sealed, the client checks the DTLS
  certificate against the signed SDP, and logs carry failure categories only, never topics, codes,
  tokens, or SDP. The hosted web app is not a supported client, because whoever serves the
  JavaScript holds the keys.
- **The link pins the keys.** The pairing code is 60 bits, so it is safe as an HPKE PSK only because
  the client seals to environment keys it got out of band: the link carries the environment id and
  both public keys (compressed P-384 points, decompressed and checked on the curve when parsed).
  Never accept a typed host and code for RTC; that would need a PAKE. Nothing is fetched over ntfy
  before pairing: an earlier key-bundle request let anyone holding one link make the environment
  publish replies from the ntfy request budget every device's reconnects depend on.
- **Only verified frames cost a publish.** The environment publishes only an answer or refusal to an
  offer that opened and verified; anything else on a mailbox is dropped without a reply. Keep it
  that way: the pairing mailbox is known to whoever saw the link.
- **No HTTP descriptor.** Version compatibility travels as `srv` in the signed answer, and an
  incompatible offer gets a signed, sealed refusal before any peer exists. Refusal reasons are open
  strings so newer environments can add them.
- **A revoked device is told, a few times.** The environment keeps reading a revoked device's
  mailbox for 30 days, or until its session would have expired. A verified offer there (stored keys,
  fresh `iat`, unseen nonce) gets a sealed `revoked` refusal, at most 3 per device a day and 30 an
  hour overall (in memory), then silence: each reply is a publish from the budget live devices
  reconnect with. The client treats `revoked` as blocked and redials only on a user action, not on
  wakeups. Revocation only marks sessions, so the `f10_rtc_devices` row survives for the window.
- **Browser publishes stay CORS-simple.** ntfy rate limits a preflight like any request and answers
  its 429 without CORS headers, so the page saw only a network error. `cache`/`firebase` go in the
  query and the HTTP client must not add trace headers.
- **Build the peer before spending the code.** A pair offer reserves a peer slot and builds the peer
  before the pairing code is spent, so a refusal or a peer failure leaves the link usable. A failure
  after the spend (sealing, or publishing the answer, e.g. an ntfy 429) revokes the new session, and
  the link has to be issued again. The slot is reserved before the offer's nonce is recorded, so a
  resend of an offer dropped as busy is answered once there is room.
- **Replay state is in memory and fails closed.** A restart reopens the 60 s window; a full window
  refuses offers rather than evicting. A nonce is recorded only after its signature verifies, each
  `kid` holds at most a fixed share of the window, and a revoked device past its reply cap is dropped
  before its nonce is recorded, so no single sender can fill it.
- **The topic prefix is part of the ntfy ACL.** Device mailboxes live under it, so the settings
  service refuses to change it while any RTC device is live, on every update path. A change revokes
  unused pairing links (their URLs name the old topic); revoked devices' mailboxes move with it, so
  their "removed" notices end.
- **WebRTC runs in one Pion sidecar process** ([`nix/f10-rtc-peer`](../../nix/f10-rtc-peer/main.go),
  whose top comment is the pipe protocol), owned by [`RtcPeers`](../../apps/server/src/rtc/RtcPeers.ts).
  It sees only offer SDP and bytes after DTLS: keys, signatures, caps and both candidate filters stay
  in Node. It must never disable DTLS fingerprint verification or get ICE servers. Its only environment
  variable is `GOMAXPROCS=2`, so a flooding device can use at most ~2 cores; if it dies, every RTC
  channel closes like a revoke. Each peer carries an `rpc` channel (`/ws`) and an `http` channel in
  one scope, so revoke, idle and sidecar death end both. Node closes a peer that receives nothing on
  either channel for a minute, since a browser message over SCTP's 1 MiB receive buffer stalls it.
  Packaged servers download it when RTC is turned on, and never run a file that doesn't match the
  sha256 their bundle pins ([host files](../operations/06_f10-release.md#host-files)).
- **`/pair` must take an RTC link before cookie pairing.** The link's host is only the web app, so
  cookie pairing would send the one-time code to the page's own server.
  [`rtcPairingGate`](../../apps/web/src/rtc/rtcPairingGate.ts) strips it from the URL first, and the
  shared pairing-URL parser ([`remote.ts`](../../packages/shared/src/remote.ts)) refuses RTC links
  for every other pairing path (desktop app links, mobile scans).

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
