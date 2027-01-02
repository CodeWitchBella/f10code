# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket, or over a WebRTC data
channel on the [end-to-end encrypted route](#end-to-end-encrypted-route). Direct access, Tailscale,
and RTC change how the client reaches the server; they do not introduce a different execution
model. F10's Linux releases accept only RTC, and its clients open nothing else to another machine (see
[Direct connections are off](#direct-connections-are-off)). This fork has no hosted relay or tunnel (upstream's T3
Connect is removed), so every route is one the client reaches itself.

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

## Direct connections are off

F10's clients refuse a plain HTTP or WebSocket connection to another machine, before any request, so
no pairing code or token can reach a server over a channel nobody verified. The price, accepted on
purpose, is that they can't reach T3 Code servers.

- **One switch.** [`directConnectionsSwitch.ts`](../../packages/client-runtime/src/connection/directConnectionsSwitch.ts)
  is a constant that only a source change turns on. Never make it a setting, URL parameter,
  environment variable or release channel: whatever can flip it can also leak a code. Development
  builds get no exception. For the same reason, a web build fails when `VITE_HTTP_URL` or
  `VITE_WS_URL` names another machine.
- **The runtime refuses, the forms explain.** Pairing, credential updates and opening a saved route
  check the switch in `packages/client-runtime`, so a client whose form forgets the check still sends
  nothing. A new way to add an environment needs the message, not another gate.
- **Two plain connections stay**, because both end on this computer: a page's own server (the
  primary connection), and the desktop's WSL backends, whose connection IDs start with `local:`.
  Only the desktop supplies those: a saved or registered `local:` entry is dropped or refused.
- **Saved direct routes are kept but never tried**, not even to check whether they answer. They wait
  for the user to pair again or remove them.
- **Test harnesses pair a plain server directly.** Their dev bundlers replace the switch's file while
  resolving it; both configs do nothing for, or refuse, a production bundle.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **F10 Code has links off, in source only.**
  [`MachineLinking`](../../apps/server/src/machineLinking.ts) refuses them in both directions
  wherever upstream's managed policy could; only tests turn it on, and no setting, flag, policy or
  release channel may. Upstream's code stays for linking over WebRTC later and for cheap rebases.
  The environment descriptor says `peerLinks: false`, unlike an old server that leaves it out, so
  clients still list links made earlier. Such a link causes no traffic: forgetting it does not end
  its session on the peer. A new path that reaches a peer must go through `PeerLinks.resolve`.
- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced. That
  lifts no rule about [layout commands](./04_environment-auth.md), which never run on the host.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects to each environment over
RTC, without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## End-to-end encrypted route

An RTC route carries the app's `/ws` session over a WebRTC data channel signaled through an
ntfy server: by default `ntfy.f10code.app`, an open server the F10 team runs, or a self-hosted one. The wire format is
[`packages/shared/src/rtc/protocol.ts`](../../packages/shared/src/rtc/protocol.ts) and the
environment side is `f10-gateway`'s [`signaling`](../../nix/f10-rtc-native/gateway/src/signaling/mod.rs).

- **Only the environment and paired devices are trusted.** ntfy, the STUN server, a future TURN
  server, and the network are not: every signaling body is signed and HPKE-sealed, the client checks the DTLS
  certificate against the signed SDP, and logs carry failure categories only, never topics, codes,
  tokens, or SDP. The hosted web app is the one exception, because whoever serves the JavaScript
  can use the keys: new installs' pairing links open there, so Settings, `f10 pair` and the pairing
  page say so, and the desktop and Android apps don't depend on it. Its content security policy
  reaches only the default ntfy server, so an environment with its own needs its own web app too.
  Each track has its own origin, and so its own pairings.
- **The link pins the keys.** The pairing code is 60 bits, so it is safe as an HPKE PSK only because
  the client seals to environment keys it got out of band: the link carries the environment id and
  both public keys (compressed P-384 points, decompressed and checked on the curve when parsed).
  Never accept a typed host and code for RTC; that would need a PAKE. Nothing is fetched over ntfy
  before pairing: an earlier key-bundle request let anyone holding one link make the environment
  publish replies from the ntfy request budget every device's reconnects depend on.
- **A link people see lacks its code.** Whatever is copied, shared or printed as text leaves `token`
  out, and the person types the code, so a leaked link alone can't pair. Typing it is safe only
  because the link still pins the keys: whoever swaps the link for one with their own can't answer
  without the code, and gets at best an offline guess at 60 bits that are worthless once the link
  expires: minutes by default, but `--ttl` allows days, which gives that guess more time. The mailbox id `mb` is random, never derived from the code, and nothing else in the link
  may give anything to check a guess against. Only two things carry the full link: QR codes, so that
  scanning stays one step, and `f10-gateway pair --json`, which SSH pairing uses with nobody there to
  type. Every client splits that one URL with `splitRtcPairingLink`
  ([`pairingLink.ts`](../../packages/shared/src/rtc/pairingLink.ts)), the Rust CLI with `split_code`.
  A link without `token` parses as `NeedsCode`, never as a valid link with an empty code, and a typed
  code stays out of URLs, history, logs and errors. Guest links keep their code.
- **The desktop app's link never has the code.** `/pair` offers `f10code://pair#…`, with the same
  address and keys. Any program can claim a custom scheme and read what it is opened with, so links
  weren't allowed to use one while they held the code; without it, a program that takes the link can
  pair no more than anyone else who saw it. Keep it that way: a page opened from a QR code shows
  the code to type, and the main process refuses a link that has one and passes on only the address
  and keys. Any website can open the scheme too, so the app only fills in the Add environment form
  and says that the link came from outside.
- **A wrong code gets no answer.** The gateway drops an offer it can't open, and an answer would let
  anyone who has the link test guesses. So clients check a code's form before they dial, and a
  timeout after a typed code says that it may be wrong and lets the person retry with the same link.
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
- **A guest has one mailbox and its own publish budget.** Anyone the link was passed on to can make
  the gateway publish from the budget devices reconnect with. So a guest's link and all its browsers
  share the link's mailbox (joining needs no new subscription, which ntfy counts as a request too),
  and every answer and refusal to guests comes out of caps sized for the smallest ntfy limits we
  document ([`limits.rs`](../../nix/f10-rtc-native/gateway/src/signaling/limits.rs)). The guest page's
  redials have to fit them. Joining may use only part of them: whoever holds an open link can make up
  a key for each try, and must not keep browsers that are already in from reconnecting. Who sent a
  frame there is decided by what opens it, the link's code or a stored browser key; the sealed `kid` only picks which one signature to check.
- **The guest page is its own entry, not a route of the app.** [`guestMain.tsx`](../../apps/web/src/guestMain.tsx)
  starts no connection runtime and no Service Worker, and keeps keys and pins per share in a database
  of its own, so a guest link never mixes with the user's environments, not even with the same
  environment in the same browser. The app's worker controls it all the same where the app is used
  too, so the worker refuses its requests: the thread is someone else's content and could name an
  address of the user's environment. Files load as blob URLs. It counts its dials as the gateway does,
  since one past the budget goes unanswered and looks like a closed link, and it retries a refusal
  that someone has to act on only when the guest asks. For the same reason a
  removed guest should learn it over the open stream: Node says `ended` and tells the gateway to cut
  the connections a second later.
- **A replaced session ends at the new one's first connection, not at pairing.** The pair offer names
  the old key and carries that key's signature over the environment's id and key and the new key, so only a device
  that holds the old key can end its session. Until the new pairing has connected once it may still
  fail, and the old one is all the device has. Pairing also proves too little: neither signature on a
  pair offer covers its recipient's key, so another host can re-seal one to this gateway. A proof that doesn't verify pairs all the same: refusing
  would only tell a device with lost keys what it can't fix. The gateway keeps the pending
  replacement in memory only, because an older gateway won't start on a state file with a field it
  doesn't know, which would break a rollback. After a restart the old session just expires.
- **Browser publishes stay CORS-simple.** ntfy rate limits a preflight like any request and answers
  its 429 without CORS headers, so the page saw only a network error. `cache`/`firebase` go in the
  query and the HTTP client must not add trace headers.
- **Build the peer before spending the code.** A pair offer reserves a peer slot and builds the peer
  before the pairing code is spent, so a refusal or a peer failure leaves the link usable. A failure
  after the spend (sealing, or publishing the answer, e.g. an ntfy 429) revokes the new session, and
  the link has to be issued again.
- **ntfy keeps offers for a minute.** Answers are sent with `cache=no`. A device sends one offer per try,
  and a gateway that starts reading during the try still finds it. The gateway asks only for offers
  younger than the device's 15 s reply window: an older one would spend a pairing link or a guest's
  budget on a device that gave up. For the same reason it reads the mailboxes only while Node is
  ready, since an offer it read earlier would be dropped and never come again. A server that keeps
  nothing works, but a starting gateway is reached at the next try. An offer dropped because too many
  peers are pending costs its whole try too.
- **Reconnects reuse one reply topic per mailbox and app process.** ntfy holds every new topic for
  hours and limits them per address and overall. So an answer to an offer the device gave up on can
  arrive during the next dial. The client remembers its latest nonces and skips such an answer; one
  with a nonce it never sent still counts as failed verification.
- **Replay state is in memory and fails closed.** A restart reopens the 60 s window, so an offer
  ntfy still holds may be answered twice, which the client ignores; a full window
  refuses offers rather than evicting. A nonce is recorded only after its signature verifies, each
  `kid` holds at most a fixed share of the window, and a revoked device past its reply cap is dropped
  before its nonce is recorded, so no single sender can fill it.
- **The token is optional.** Without one the environment reads mailboxes and writes replies as
  anyone, which an open server allows and which costs nothing secret: frames are sealed and signed,
  and mailbox ids are random. What a token buys is ntfy's per-user rate limits instead of the
  per-IP budget the environment's devices share, so `settings.test` checks that others are kept out
  only when one is set.
- **The topic prefix is part of the ntfy ACL.** Device mailboxes live under it, so the settings
  service refuses to change it while any RTC device is live, on every update path. A change revokes
  unused pairing links (their URLs name the old topic); revoked devices' mailboxes move with it, so
  their "removed" notices end.
- **WebRTC terminates in `f10-gateway`** ([`nix/f10-rtc-native/gateway`](../../nix/f10-rtc-native/gateway)),
  a Rust process on str0m that starts Node and is the only way into the environment. It must never
  disable DTLS fingerprint verification or get a TURN server: its only ICE server is the setting's
  `stun:` URL, and the environment never relays. DTLS prefers the post-quantum hybrid X25519MLKEM768
  and falls back to X25519 for clients without it. Don't drop the fallback yet: Safari 27, and so every
  browser on iOS, has DTLS 1.3 without the hybrid. A client that offers the hybrid always gets it, as
  the handshake authenticates the offered groups. Signaling (HPKE) and all signatures are still
  classical, so don't call remote access post-quantum as a whole. Each peer carries an `rpc` channel (`/ws`) and an
  `http` channel in one scope, so revoke, idle and gateway death end both. Releases bundle it beside
  `t3` and never ship a build that doesn't match the sha256 their bundle pins
  ([host files](../operations/06_f10-release.md#host-files)).
- **The webhook listener is the gateway's only unauthenticated HTTP.** It exists while `hooksListen`
  is set, and takes one route, matched on the raw bytes of the request target
  ([`hooks/http1.rs`](../../nix/f10-rtc-native/gateway/src/hooks/http1.rs)). Nothing is decoded or
  normalised, so no spelling can mean one path to the gateway and another to Node's router. That is
  why hook ids travel as base64url: they hold characters a URL would have to escape. Node checks the
  path again before it runs the full router without a session. Tokens and signatures are checked
  only in Node, so the gateway can't tell a made-up token before Node answers. It remembers which
  paths Node took a delivery on, and gives each its own budget
  ([`hooks/admission.rs`](../../nix/f10-rtc-native/gateway/src/hooks/admission.rs)): without that,
  anyone could keep real deliveries out with a trickle of junk. All strangers together count as one
  more sender. No sender gets more than half of the places, and a body that stalls yields its place
  when another request waits, so the holder of one valid URL can't stop the other hooks. The memory
  is lost when the gateway restarts, so during a flood a hook's first delivery still competes with
  strangers.
- **The desktop's pipes outlive the server.** The gateway restarts Node by itself, on the pipes the
  desktop opened for the first one. It keeps the startup configuration in memory and gives each Node
  a copy ([`run/bootstrap.rs`](../../nix/f10-rtc-native/gateway/src/run/bootstrap.rs)), so nothing
  in that configuration may be single-use. Whatever else the desktop says only once per server must
  be said again when the gateway reports a new Node
  ([`DesktopBackendManager.ts`](../../apps/desktop/src/backend/DesktopBackendManager.ts)), and
  readers must skip the rest of a line that a killed Node left behind.
- **The gateway confirms a change only once it is on disk.** A revoke or a setting it can't save
  still applies (a revoked device is cut off on a full disk too), but the caller gets
  `state_unsaved`, because the old state comes back with the next start. New links and devices that
  can't be saved are undone instead.
- **Accepted gaps of the server fence** (user-facing list in
  [install.md](../user/install.md#what-the-linux-servers-fence-changes)):
  - `--state` must already be the resolved path: a symlink in it sits where Node can write, so
    `run` refuses one instead of resolving it. Whoever builds the command resolves it: `service
    install`, the desktop and a foreground `t3 serve` do.
  - The `.deb`'s AppArmor profile is `unconfined` with `userns`, and children inherit the label, so
    the packaged `f10-gateway` lifts Ubuntu's user-namespace restriction for every local user.
  - Where SELinux confines pasta (Fedora) it runs with `--no-netns-quit`, so a gateway killed outside
    its unit leaves pasta running; the next start stops it by its pid file.
  - The desktop adds `--allow-loopback-in-peer-connection` for its own loopback RTC session. The
    switch is process-wide, so frames in the window can gather loopback candidates too; Browser-panel
    guests are held to `default_public_interface_only`
    ([`guestWebRtc.ts`](../../apps/desktop/src/preview/guestWebRtc.ts)).
- **ICE config travels in answers; a mismatch re-dials.** Every accepted answer names the STUN
  server its SDP was gathered with (`stun`, `turn` later) and the client saves it with its pins. When
  it differs from what the offer was built with, the client drops that attempt as soon as the answer
  verifies and dials once more with it ([`dialer.ts`](../../packages/client-runtime/src/rtc/dialer.ts)):
  no ICE restart, so no new message type or gateway renegotiation. Never loop: one
  re-dial per connect. TURN credentials that expire will use the same rule. The dropped attempt (and
  the pairing peer below) is never announced, so it holds a pending and a per-session slot for
  `CONNECT_TIMEOUT` (20 s) in [`peer.rs`](../../nix/f10-rtc-native/gateway/src/peers/peer.rs): no
  channel has opened, so the gateway can't tell it from a slow connect.
- **Pairing ends at the verified pair answer.** The pair-offer can't carry ICE config the client
  doesn't have yet, so the client saves the environment then and lets the supervisor dial with the
  answer's STUN server. Waiting for the pairing peer's channel failed every pairing across two NATs
  after the code was spent.
- **Candidates fill a byte budget, not a count** ([`sdp.ts`](../../packages/shared/src/rtc/sdp.ts)).
  `fitSdp` measures the message being sealed without its SDP and keeps candidates, in rank order,
  while the sealed body stays under ntfy's limit: srflx, then relay, then hosts (LAN, Tailscale and
  public IPv4 before other IPv6, likely virtual bridges and extra addresses of one /64 last, each
  tier alternating address families). Fixed per-type caps dropped useful hosts on dual-stack
  laptops with Wi-Fi, Ethernet and Tailscale; neither str0m nor browsers order candidates by
  priority, so position-based cuts drop the srflx ones. Pair-answers carry the most besides SDP, so
  they keep the fewest. Lines lose attributes peers ignore (`generation`, `ufrag`, `network-*`).
  The environment also re-ranks a received offer and keeps a fixed number, since a paired device
  otherwise chooses every address the gateway sends checks to.
- **`/pair` must take an RTC link before cookie pairing.** The link's host is only the web app, so
  cookie pairing would send the one-time code to the page's own server.
  [`rtcPairingGate`](../../apps/web/src/rtc/rtcPairingGate.ts) strips it from the URL first, and the
  shared pairing-URL parser ([`remote.ts`](../../packages/shared/src/remote.ts)) refuses RTC links
  for every other pairing path (pasted links, mobile scans).

## HTTP channel

An RTC peer's `http` channel carries the first-party HTTP routes (assets, uploads, history, voice,
previews, device hub) for that peer's session.
[`RtcHttpServer`](../../apps/server/src/rtc/RtcHttpServer.ts) serves it; the framing is
[`httpChannelFrames.ts`](../../packages/shared/src/rtc/httpChannelFrames.ts).

- **A second channel, not frames mixed into `rpc`.** Bulk bodies get their own buffered amount and
  can be closed alone, and `/ws` framing stays untouched. Both channels still share one SCTP
  association, so each sender keeps DATA under a 256 KiB buffered window (round-robin across
  streams); a separate channel alone left RPC 12-13 ms behind bulk in Chromium.
- **Stream rules.** Only the client opens streams; ids increase and are never reused. Each side may
  send DATA up to its credit (256 KiB per stream, plus every CREDIT received) and grants credit as
  it consumes, in batches of half that. Response bodies are read only as credit opens, and a
  WebSocket route that queues more than 8 MiB the client hasn't taken is reset `too_large` (and past
  64 MiB across a channel's sockets, the fullest one is), so memory is bounded whatever the other
  side does. `rpc` has no streams to reset, so past 64 MiB queued for one device the server closes
  its fullest connection and the client resyncs on a new one; only the desktop's own window is exempt.
  That budget also holds what a device sends before `/ws` reads it: the gateway opens channels while
  the server starts, and `/ws` waits until the server accepts commands.
  Both limits charge each queued message a fixed cost, or tiny ones would get past them, and an unread
  request body merges its small frames for the same reason. Not limited: requests still being
  answered, an unfinished incoming `rpc` message below 100 MiB, and what a channel's WebSocket
  streams hold together in small parts of unfinished messages. A stream ends when
  both sides sent END, or either sent RESET; frames for an ended stream are ignored. Malformed
  frames, a non-increasing REQ id, a frame the sender's role may not send, and an id never opened
  close the channel; a frame breaking only its stream's rules (DATA past credit or after END) resets
  it `protocol`. The server allows 128 open streams per channel, 16 for a guest (`refused` past
  that; the guest page has to queue its requests). The app's client
  splits them into pools: 32 plain requests (the rest wait), 32 for the app's own sockets and 64
  for desktop preview-tunnel pipes, so a preview page's many connections can't starve the app (a
  socket past its pool fails at once). When
  the server ENDs first, the client stops sending and ENDs too. WebSocket upgrades are streams with
  `ws: true`: RES 101, then one message per DATA (`u8 flags`, text and more-follows), END carries
  the close code. Credit counts the flags byte.
- **In-process dispatch, never loopback.** Requests run through the server's own router with a
  context reference (`RtcChannelRequest`) that `EnvironmentAuth` answers before any credential, so
  every route's scope check applies unchanged. A loopback hop would make every request look local.
  `rpc` channels run through the same router to `/ws`, but their session hangs on the request object
  ([`RtcWsRequest.ts`](../../apps/server/src/rtc/RtcWsRequest.ts)), never in the context: RPC handlers
  start work that outlives the call and would inherit the device's session.
- **A packaged server has no TCP listener.** Its HTTP server listens on the host CLI's Unix socket
  ([`hostCliSocket.ts`](../../apps/server/src/gateway/hostCliSocket.ts)). Without a usable runtime
  folder it listens nowhere, and only host commands stop working; never fall back to a port. The
  socket grants no trust: a request over it has no peer address and authenticates like any other.
  `server-runtime.json` then says `port: 0`, because older CLIs need the field to see that a server
  runs, so "is it running" must never ask for a port. Dev servers keep their port for Vite's proxy,
  so only packaged builds and the release smokes run this path.
- **Auth.** The channel's session authorizes every request, with its grant re-read per request
  (revoked or expired answers 401; revoke also closes the peer through `/ws`). Cookies,
  `Authorization`, DPoP, host and forwarding headers are dropped (headers are allowlisted), and only
  first-party route prefixes are reachable (compared as the router matches: any case, decoded, cut
  at `;`); credential-minting routes (`/oauth/*`, browser-session,
  websocket-ticket), outside callers (MCP, peer links, webhooks) and browser traces 404
  before dispatch. The guest routes are the reverse: only a guest reaches them, and nothing else. An allowed path no route matches 404s, never the SPA fallback; of the static app
  only the EPUB reader's files (`isEpubReaderPath`) are served, for mobile's reader grants.
  Requests are remote for every network check (their host is `rtc.invalid`), but uploads get the direct 2 GiB
  limit (the RTC `/ws` advertises it too): there is no relay body limit to respect.
- **The server owns the timeouts.** Node's HTTP server timeouts don't apply; a request body that
  sends nothing for 60 s while it has credit is reset `timeout`. A device's responses wait on credit
  indefinitely (a paused video holds its stream); the client resets what it no longer needs. A guest
  isn't trusted with that: its response is reset `timeout` once part of it has been queued for 60 s
  with none of it sent, and `too_large` when a channel leaves too much unread. An event stream with
  nothing to send never times out.
- **Routes that read Node's socket** go through `upgradeTransport`. The preview tunnel refuses
  every port this process listens on, read live from `/proc` (a channel request has no arrival
  port to compare; off Linux, direct requests compare only that), and device WebRTC streams answer 501
  (`x-t3-rtc-unsupported`): they need ICE reachability to the host. MJPEG and AVCC work.

### On the client

The page holds the channel ([`httpExecutor.ts`](../../packages/client-runtime/src/rtc/httpExecutor.ts)),
and the environment's HTTP base URL is the app's own prefix `/__f10/env/<id>/`. A Service Worker
([`f10-sw.js`](../../apps/web/public/f10-sw.js), page side in
[`serviceWorkerBridge.ts`](../../apps/web/src/rtc/serviceWorkerBridge.ts)) serves the browser's loads
there by handing each one to a window with a channel for that environment; workers can't hold a
peer.

- **Env content is same-origin with the app under the prefix.** The worker forces
  `Content-Security-Policy: sandbox` (on top of the server's) on every document it serves, and the
  window drops `Set-Cookie` and `Service-Worker-Allowed` before answering it (desktop's `f10render`
  answers share that filter), so nothing the environment serves runs as the app. A
  redirect is kept only if it stays under the same environment's prefix; any other becomes 502,
  since the browser would follow it on the app's origin.
- **Navigations only read.** Any site can navigate to the prefix (a form POST, a link, a frame),
  and the channel authorizes as the device with no cookie to withhold, so a forwarded navigation is
  a CSRF. The worker (and the window, again) refuses non-GET/HEAD navigations with 405. It
  refuses with 403 navigations whose referrer is another origin (a strippable extra layer) and,
  in the window too, any navigation outside the paths the app opens in a tab or frame (assets,
  preview downloads), so a GET added later is never navigable by accident. Documents also get
  `frame-ancestors 'self'`: the app frames them.
- **The worker stays off the app's own loads.** Where static routing exists (Chromium) it routes
  everything outside the prefix to the network at install; elsewhere each app load still starts it.
  Removing the last RTC pairing unregisters it, so only RTC users pay that.
  Servers, Vite and desktop answer 404 under `/__f10/`, so a load the worker missed never gets the SPA.
- **Sandboxed documents can't use it.** A `sandbox`-attribute frame, and the subresources of a
  CSP-sandboxed document, bypass the worker in every engine, so agent HTML (renders, HTML file
  previews, MCP apps) stays labelled on web routes over RTC.
- **Desktop runs the same worker.** `f10code`/`f10code-dev` allow Service Workers, so env HTTP needs
  no extra scheme. A separate `f10env` scheme was rejected: Electron 44 skips CORS on `corsEnabled`
  `protocol.handle` schemes, so any page in the session could read it. For the same reason no
  desktop scheme is `corsEnabled` (the dev proxy also serves only GET/HEAD, never backend paths).
- **Desktop renders agent HTML from `f10render://<grantId>/`** ([`ElectronRenderProtocol.ts`](../../apps/desktop/src/electron/ElectronRenderProtocol.ts),
  [`desktopRenderFrames.ts`](../../apps/web/src/rtc/desktopRenderFrames.ts)). Main forwards each
  GET/HEAD over a `MessageChannelMain` port to the app window, which serves it on the channel. A
  grant id is random and stands for one environment and one asset token's prefix, so a frame
  reaches only its own files and never sees the token. Frames stay opaque (no
  `allow-same-origin`) and the scheme is not `corsEnabled`, so frames and other pages can't read
  each other's grants or the app. MCP apps keep their label.
- **WebSockets never touch the worker** (it can't intercept them). Voice, the server browser stream
  and the device hub open their routes as streams on the page's own channel
  ([`httpSocket.ts`](../../packages/client-runtime/src/rtc/httpSocket.ts)), with no ticket: the
  channel's session authorizes them. They still count as unavailable while HTTP does, so one flag
  gates every RTC feature. An upgrade or a close the server doesn't answer in 30 s resets the
  stream, since a route stuck writing to its target never sees the close.
- **HTTP counts as available only once the worker controls the page** and answered a ping with the
  page's protocol version. A hard reload leaves the page uncontrolled until it asks the worker to
  claim it; an old worker after an update answers mismatched pages 503 until it is replaced.
  Without a worker (insecure origin, disabled, purged) the route keeps the unavailable labels.
- **Responses are pulled.** The page reads one chunk per worker pull and the executor grants channel
  credit only as it reads, so a paused video holds the server instead of buffering the file. While
  worker requests are open the page posts a keepalive every 10 s: Firefox otherwise ends a worker's
  streams about 30 s after its last event, without an error. The executor errors a body shorter than
  its `Content-Length` (or `Content-Range`), so truncation is never silent.
- **A MessagePort never reports that its page went away.** While it waits on a head or a body pull
  the worker checks that the serving window still exists, and a head times out, so closing the tab
  that serves another window's loads fails them (a GET retries on another window) instead of
  stalling.

### On mobile

Android runs the same client runtime over a native data-channel library (Rust, str0m; built in
[`nix/f10-rtc-native`](../../nix/f10-rtc-native), bound through the Nitro module in
[`apps/mobile/modules/f10-rtc`](../../apps/mobile/modules/f10-rtc)). iOS has the module's vault
code but no build yet, so its RTC routes report unsupported.

- **Crypto goes through the `RtcCrypto` seam** ([`rtcCrypto.ts`](../../packages/shared/src/rtc/rtcCrypto.ts)).
  The default is WebCrypto with `@hpke/core`; mobile provides
  [`nativeRtcCrypto.ts`](../../apps/mobile/src/rtc/nativeRtcCrypto.ts), where keys are opaque
  `RtcNativeKey` handles in the native vault, addressed by alias. Native private keys are never
  exported to JS; never add a path that does, and never hand a native key to the WebCrypto
  provider (it throws `RtcCryptoDefect`). Both providers must stay byte-compatible with the server.
- **Native loaders reach env HTTP through a loopback bridge, not a worker.** Images, video, PDFs,
  read-aloud audio and WebViews can only load URLs, so the native library listens on `127.0.0.1`
  ([`bridge/mod.rs`](../../nix/f10-rtc-native/native/src/bridge/mod.rs), JS side
  [`loopbackBridge.ts`](../../apps/mobile/src/rtc/loopbackBridge.ts)) and forwards each load to the
  route's executor. Any app on the phone can reach loopback, so the bridge refuses every request
  that doesn't carry a registered random secret; the app's own requests never use it. Only the
  EPUB reader's and an HTML file page's grants get CORS (both have an opaque origin); the server's
  wildcard CORS is stripped everywhere else, or any web page could read the bridge. See
  [`bridge/mod.rs`](../../nix/f10-rtc-native/native/src/bridge/mod.rs) and
  [`loopbackBridge.ts`](../../apps/mobile/src/rtc/loopbackBridge.ts) for the checks and grant kinds.
- **A streamed browser tab reaches its WebView through React Native, not the bridge.** Only the route
  can open an encrypted socket, and the bridge carries no WebSockets, so
  [`previewStreamRelay.ts`](../../apps/mobile/src/features/browser/previewStreamRelay.ts) opens it and
  passes frames in as base64. A frame's acknowledgement comes back the same way, so the server's frame
  window also paces that step; don't acknowledge in React Native. The WebView gets no address or
  secret of the bridge, and React Native closes the sockets itself, since a WebView in the background
  may not run and an open one keeps a VM awake.
- **An HTML file with scripts needs its own view, not just a policy.** CSP alone lets a page out
  through WebRTC, `preconnect` and `dns-prefetch`, and only Chromium's `Connection-Allowlist` stops
  the last one, so
  [`T3OfflinePageView`](../../apps/mobile/modules/t3-preview-tunnel/android/src/main/java/expo/modules/t3previewtunnel/T3OfflinePageView.kt)
  refuses older WebViews and the file falls back to the strict policy every other document gets.
  Adding `allow-scripts` to that policy instead would reopen all three. The view's proxy override
  is app-wide, so while such a page is open every other WebView reaches only the bridge. Agent
  visuals, and HTML files over a direct connection, stay in the ordinary WebView, which asks for
  the header and removes WebRTC with a script that runs before each document. Below WebView 152 a
  hostile page can still reach other hosts through `preconnect` and `dns-prefetch`, so a VM thread's
  visual waits for a tap there ([`pageSealing.ts`](../../apps/mobile/src/lib/pageSealing.ts)).
- **`Connection-Allowlist` needs the page guard.** A `javascript:` frame escapes the header while it
  navigates itself (seen on Chromium 152 and 157, so in Electron too), and skips scripts a phone app
  runs before the page. The server therefore puts
  [`htmlPageGuard.ts`](../../packages/shared/src/htmlPageGuard.ts) first in every page it serves
  framed, which refuses such addresses. Only a Trusted Types policy named `default` can let one
  through, so the page gets one that doesn't, and `trusted-types` forbids another; frames inherit
  that, or a page could undo the rule in one. Frames and workers therefore have no `default` either:
  the guard also goes before their code and passes strings through a named policy, which can't
  approve an address. That part is for compatibility only: what it misses is refused. The script and
  its policy travel in the document together: a `require-trusted-types-for` header without the
  script would break the page's own code. The `.framed` suffix asks for both, also over RTC, where
  the desktop app sets the header itself: `SealedFrame` gets every address through
  [`renderFrameUrl`](../../apps/web/src/rtc/desktopRenderFrames.ts), which adds it before a grant
  hides the token.
- **A VM thread's `html_render` page reaches its thread's allowlist, straight from the reader's
  device.** The server names the hosts in both headers, from the current settings on every load
  ([`vmPageNetwork.ts`](../../apps/server/src/assets/vmPageNetwork.ts),
  [`pageNetwork.ts`](../../packages/shared/src/pageNetwork.ts)). Neither header is enough alone: the
  policy leaves WebRTC and name lookups open, and `Connection-Allowlist` lets the page frame an
  allowed host, whose own document then has no limits. So no host is ever in `frame-src`, and
  redirects stay blocked, because the header checks only their first address. A header can't refuse
  the local address an allowed name resolves to, as the VM proxy does; names that are local by
  definition are left out.
  The desktop shell and the phone bridge replace the server's headers, because a second
  `Connection-Allowlist` is ignored, not combined. They widen theirs only for a grant the client made
  for a page of a thread the host calls a VM thread, and write it anew from the host names they
  recognize. The server knows the page by the UUID version in its attachment id
  (`createHtmlRenderAttachmentId`): publish through that function, or the page stays offline.
- **A browser that can't seal a page asks first.** Firefox, Safari and Chromium below 152 have no
  complete `Connection-Allowlist`, so a page there can send what it holds through WebRTC,
  `preconnect`, name lookups and focused links, and no script of ours can close that. In the web app
  [`SealedFrame`](../../apps/web/src/components/files/SealedFrame.tsx) shows a card instead and loads
  nothing of the page until the reader asks for it. Frame agent or project HTML only through it, and
  only from the server: a draft's own HTML shows as source until its upload can be framed, because a
  local blob gets neither the header nor the guard. The answer counts for the file, so also for its
  later versions, and a project page can read the web files, PDFs and media in its folder and below.
  Not covered: "Open in browser", where the page is a tab and not framed; MCP apps, see below;
  and older servers. One from before the header, such as T3 Code
  0.1.17, never sends it over a direct connection, and one that doesn't know the `.framed` suffix
  yet leaves it out over plain HTTP to an address other than localhost. The frame can't tell, and
  Chromium shows their pages unsealed without a card.
  [`canSealPages`](../../apps/web/src/components/files/pageSealing.ts) decides by version, not by
  testing for the header: Firefox 162 with the header switched on passes such a test and still leaks
  through lookups in inner frames and focused links. A Firefox version can lose the card once it has
  the header on by default and a set of hostile pages run against that version sends nothing: the
  page itself, `srcdoc`, `blob:`, `data:` and nested frames, the project's own SVG and HTML in a
  frame, and links focused by script, each trying WebRTC, `preconnect` and `dns-prefetch`.
- **MCP apps are sealed where the browser can, and never ask.** Every app document gets the page
  guard and a `Connection-Allowlist` with the hosts its own policy names
  ([`mcpAppConnectionAllowlist`](../../packages/shared/src/mcpApp.ts)), whatever its address looks
  like: no app is shown any other way. Both headers, the allowlist and the policy itself, are built
  from the domains named by the policy tag at the start of the stored document, so apps in old
  threads get them too, and a document without that tag gets the strictest ones. The policy must be
  a header: browsers ignore a tag that a stray character before the doctype pushed into the body.
  The allowlist needs `redirects=allow`, or declared services that redirect break. Then the policy
  still stops a request redirected to an undeclared host, but nothing stops the app from leaving its
  page through a declared host's redirect; it is stopped after that. WebRTC doesn't work in a sealed
  app, not even within its page. There is no card in browsers that can't seal: the app's server
  already has the tool's input and wrote its result, so only others' code or content in the app
  could give them to someone new, and a card on every app would not say which one does that.
- **PDFs open in PDF.js, never in the browser's own viewer.** That one needs a frame without a
  sandbox. A file's name, its claimed type and the server's answer can disagree about what it is,
  and any other document there runs with the app's origin; `<embed type="application/pdf">` runs
  HTML too when the server answers with it. A link in a PDF can also replace the whole app there.
- **`Connection-Allowlist` goes on documents only.** Every type a browser shows as a document that
  can hold links needs it, also an SVG or XML file without scripts, or a project's page could look
  up names through its own files. No other answer may have it: Electron 44 (Chromium 152) crashes as
  a whole when a navigation with the header shows no document: a download, or a 204 answer.
  The desktop app drops the header from such answers to requests in its window and the browser panel
  ([`ConnectionAllowlistCrash.ts`](../../apps/desktop/src/electron/ConnectionAllowlistCrash.ts)).
  Environment answers that the app serves itself follow the same rule (`envResponseHeaders`).
  [`connectionAllowlistHeaders`](../../packages/shared/src/devProxy.ts) decides for the server, the
  desktop shell and the phone bridge; an MCP app's own header is set where only its document is
  served.
- **The port is held for the process.** The bridge serves only while the app is in the foreground
  with an RTC route attached. Otherwise it is paused (connections
  close, new ones are accepted and closed unread) instead of unbinding: another app could bind a
  freed port and receive the secret URLs that open WebViews and media retries still hold. If the
  port ever changes anyway, JS drops every secret and routes re-dial.
- **No bridge URL may leave the app.** `tryOpenExternalUrl`/`tryOpenWebLink` refuse them
  ([`openExternalUrl.ts`](../../apps/mobile/src/lib/openExternalUrl.ts)), so "Open in browser" is
  hidden for bridge files; Save/Share copy the bytes instead. Nothing logs paths or secrets.
- **One bridge owner per JS runtime.** Each runtime's module instance is one owner; every resume
  calls `bridgeStart` again under it. A start from a new owner (a reload) unregisters every secret
  of the old one and ends its in-flight requests, so reloads don't exhaust the secret table.
- **Dials happen only in the foreground.** The `RtcDialGate` ([`nativeRtcLayer.ts`](../../apps/mobile/src/rtc/nativeRtcLayer.ts),
  [`dialInForeground`](../../packages/client-runtime/src/rtc/dialer.ts)) cancels a dial the app
  leaves for the background and starts a fresh one on return, without counting a failure: iOS
  suspends a backgrounded app and fails its DTLS handshakes, and Android reports in-app activities
  (picker, share sheet) as background too. There is no background ntfy listening.
- **A network change re-dials an RTC route at once** (supervisor, `network-changed`). A path is
  pinned to the interface it was gathered on and there is no ICE restart, so probing is useless.
  [`network-state.ts`](../../apps/mobile/src/connection/network-state.ts) settles events and counts
  only a new network type or interface address set; that fingerprint is a hash of private
  addresses and must never be logged or sent.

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
- **Over RTC the app window carries each connection.** Main can't reach an RTC environment, so the
  window answers the access request with a pipe marker and main hands it a `MessageChannelMain`
  port per connection ([`RendererPipe.ts`](../../apps/desktop/src/preview/RendererPipe.ts),
  [`desktopPreviewPipe.ts`](../../apps/web/src/rtc/desktopPreviewPipe.ts)); the window opens the
  tunnel as a socket on its channel. Bytes are copied (main's ports drop transfers), and each side
  keeps at most 1 MiB unacknowledged, so a slow page or environment holds the other end back as
  the direct tunnel's socket does. No window means the connection is refused. Port forwards and
  the same-machine probe take the same path.

## The desktop draws agents' HTML in the Flatpak

Under the gateway's fence headless Chrome can't have a sandbox: Flatpak refuses it namespaces, and the
portal that zypak uses instead is on the session bus, which Node doesn't get. So there
[`HtmlRender.ts`](../../apps/server/src/htmlRender/HtmlRender.ts) sends each page over the desktop's
browser pipe to [`AgentPages.ts`](../../apps/desktop/src/preview/AgentPages.ts), and it never falls
back to headless Chrome.

- **Main trusts neither side.** The server sends a page, its hosts and a loopback port, never a proxy
  address or a window setting. What holds the page is set in main, so a taken-over server can't get
  one drawn with less, nor with a proxy off this machine.
- **It takes both the dead proxy and `Connection-Allowlist`.** Chromium looks up `dns-prefetch` names
  without asking the proxy. The header stops that, but not in a `javascript:` frame, so the page guard
  refuses those. Remove one of the three and a page can leak through name lookups.
- **`offscreen: true` is load-bearing**: a view that isn't shown never answers a screenshot without it.
  So is `about:blank`: a view that never loaded anything never answers the debugger.
- **Two in-memory sessions, whichever thread asks, each emptied before every page.** Electron never
  frees a session, so one per thread would let the server grow main without limit.
- **No CDP domain is enabled, and nothing is evaluated in the page's world.** CDP events and answers
  reach main whole: one 500 MB `console.log` took it to 2.5 GB and froze the app's window for 4
  seconds. The page keeps its own console instead, and a world it can't touch reads that back with
  limits ([`agentPageConsole.ts`](../../apps/desktop/src/preview/agentPageConsole.ts)). This isn't
  a limit on a page that means harm: Chromium itself sends its browser process a frame's console, a
  huge `location.hash`, history state or frame name whole, and that still costs main gigabytes and up
  to 5 seconds. A page shown in a thread can send the same.
- **CSP `sandbox` without modals.** A dialog or print preview would open on the user's screen. The
  opaque origin is also what the reader gives the page, so `localStorage` throws in both.

## A VM's servers in the Flatpak have a Chrome of their own

[A VM's page](./18_vm-threads.md) is drawn by headless Chrome, which there only main can start with a
sandbox. [`VmPreviewBrowsers.ts`](../../apps/desktop/src/preview/VmPreviewBrowsers.ts) runs one per VM through
[`f10-vm-browser.py`](../../packaging/flatpak/f10-vm-browser.py), and the server drives it over a TCP
connection that main joins to Chrome's pipes without reading it.

- **The server names two ports on 127.0.0.1, nothing else.** Any user of this computer can connect to them, so main
  opens the first with a secret and those who say nothing make room for it. Flags, paths, the download and the limits are
  main's. Chrome is unpacked and the sockets are made in `mainPrivateDir`, which the server can't write:
  elsewhere it could swap a folder for a link before the portal opens it.
- **A second connection carries nothing and says when the server is gone.** Main joins the first to Chrome's
  pipes with backpressure, so while Chrome doesn't read, main doesn't either and never sees that one end. The end of either
  ends the browser, and all browsers end with the backend. It isn't a command because the kernel closes it for a
  server that was killed, and because the server can say nothing with it: any byte ends its own browser.
- **Two sandboxes, one inside the other.** zypak starts Chrome's sandboxed processes through the portal,
  so it needs the session bus, and a bus reaches the portals that open links on the user's desktop.
  The outer sandbox has the bus and passes on what zypak says up to its one `Spawn`, which is over before
  there is a page; any other connection closes then. The inner one, Chrome's, has no bus. Flatpak can't filter the
  bus for a sub-sandbox.
- **The outer one kills all that is left before it ends**, and nothing may stop it on the way. bubblewrap waits for
  every process in its sandbox, and only a browser that means well ends when its pipes close. When main was killed, the
  launcher's own output is a dead pipe, or one that a page filled.
- **Memory is counted, not capped**: there is no systemd scope to be had, and `RLIMIT_AS` breaks Chrome. The
  count covers shared memory, memory files and the sandbox's tmpfs. It's read ten times a second, so
  a fast page overshoots by some hundred megabytes. Memory that a taken-over browser hides from the count (a memory
  file it only maps or has in flight) ends it once this computer has 5% left.
- **So nothing the browser does may slow the count.** Hard limits on files and tasks and a lower priority are set before
  Chrome runs, and a look at its open files goes on over several counts instead of delaying one. It runs as the same user as
  the outer sandbox and in its pid namespace, which zypak needs. Landlock keeps it from signalling that one, and a
  system call filter from lowering its priority and limits. The filter goes by pid, so the outer sandbox starts every
  thread it needs before the browser.
- **`WidevineCdm` is the folder's name** because zypak shows Chrome's processes no other folder outside `/app`.
- A kernel without Landlock's scopes (ABI 6) opens no page.
- [The Flatpak's smoke](../../scripts/f10-flatpak-browser-smoke.py) looks at the processes from outside, since a
  change in zypak or the runtime could leave Chrome's sandbox out and still draw every page. When you change what it
  checks, weaken the launcher or Chrome's flags to see it fail for that reason: a page without a sandbox may
  just not load.

## Access and process ownership are separate

- Tailscale only makes a host reachable; auth remains the environment's responsibility.
- SSH only [fetches a pairing link](../../packages/ssh/src/pairing.ts); the connection is then RTC. The
  link and the ntfy token travel on stdin and stdout, never in argv. Desktop never installs, starts,
  or stops a remote server.
- The window may be compromised, so it can only ask for a pairing. Before settings go to a remote or
  its remote access turns on, the desktop's main process reads the remote again and asks in a native
  dialog; the window neither supplies nor sees what is agreed to. The connection that applies it is
  [pinned](../../packages/ssh/src/hostKey.ts) to the host key the dialog named, because the
  Flatpak's ssh trusts new hosts on first use.
- A command the UI gives to paste into a host terminal runs outside the fence, often as root. So
  clients build it (`packages/shared/src/hostCommands.ts`) from fixed text and checked fields, and
  show none when a check fails. Don't put a command's text into a contract for the UI to offer: the
  one it still copies as sent is a provider's `versionAdvisory.updateCommand`. A path goes into a
  command only through [`hostPathWord`](../../packages/shared/src/hostPath.ts): the user's shell may
  be bash, zsh or fish, which read `\` in quotes differently, and an invisible character would make
  the folder shown differ from the one granted.
- In the Flatpak, main runs outside the fence that holds the server, so a file the server can write is
  the server's word. The fence [lists the app folders the server may write](../../nix/f10-rtc-native/gateway/src/fence/flatpak.rs)
  rather than those it may not, because main and its libraries read folders nobody here chose (NSS,
  font and GPU caches). A file only main reads goes in
  [`mainPrivateDir`](../../apps/desktop/src/app/DesktopEnvironment.ts), Electron's user data; what must
  be shared must not name programs, hold code, or add a server. Main also opens files on the server's
  behalf (uploads, downloads) only after [checking them](../../apps/desktop/src/preview/serverFiles.ts),
  and opens a shared file as [one that may be a pipe or a link](../../apps/desktop/src/app/readServerFile.ts).
- The server drives preview tabs over main's debugger, and Electron's reaches the app window and any
  page the tab shows, `file:` included. So main [limits the commands](../../apps/desktop/src/preview/cdpPolicy.ts)
  to the tab's own page. The server also picks a tab's first address, which is no command: main attaches a
  webview only on a web page or `about:blank`, and takes a tab that shows anything else from the server.
- Below Landlock ABI 9 the server can still connect to the session bus, so it can probably ask the Secret
  portal for the app's key and forge an old connection catalog for the one-time import. Accepted, as the
  [bus itself](./18_vm-threads.md) is, until ABI 9 is required.
- Only the gateway makes that fence. The server packages have the full one but no Electron; a desktop
  outside the Flatpak (macOS, Windows, dev) starts its server with no fence at all. Where a fenced server
  runs with the user's files, it can write `~/.ssh/config` as it can `~/.bashrc`: there the fence
  guards against bugs, not a hostile server.
- An environment paired over SSH keeps the SSH host on its RTC route. Only editor links use it.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
