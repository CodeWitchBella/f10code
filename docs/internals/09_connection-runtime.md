# Connection runtime

Web, desktop, and mobile share one connection owner per environment in `packages/client-runtime`.
Platform code supplies storage, credentials, network signals, and lifecycle events; React views
consume the runtime. Keeping retry and session ownership here prevents competing reconnect loops.

## One transport retry owner

- The [supervisor](../../packages/client-runtime/src/connection/supervisor.ts) is the sole owner of
  transport retries. Endpoint resolution and opening an RPC session are single attempts. Transient
  failures use jittered, capped exponential backoff that resets only after a connection stays up;
  offline and auth failures wait for an explicit wakeup. A failure only pairing again can fix (a
  revoked device, or a saved [direct](./05_remote.md#direct-connections-are-off) or SSH route) waits
  for the user: no wakeup may retry it.
- A better route connects beside the live session, which ends only once the new one is ready. That
  is what makes it safe to reconnect over the last working route first, whatever the saved order:
  otherwise a LAN address the device has left delays every reconnect.
- Foregrounding, network changes, explicit retries, offline reports, and a request the socket
  leaves unanswered probe the established session rather than blindly reconnecting (OS offline
  reports are often wrong, especially for loopback). Only a failed probe replaces the socket, with
  one exception: a socket that died during suspension can give no close event. On mobile resume
  or desktop system wake, a slow probe races a replacement connection. A successful probe keeps
  the existing subscriptions because the socket has delivered all earlier updates. Desktop uses
  Electron's resume event because the window can stay visible across sleep. Ordinary visibility
  changes still give a busy host time to answer.
- Android stops JS timers while the app is in the background (iOS runs them only during its short
  background grace). Pings, debounces, and periodic checks go quiet there, so anything that must
  reach a host as the app backgrounds is sent from the AppState event, not behind a timer.
- The [registry](../../packages/client-runtime/src/connection/registry.ts) scopes connections by
  environment. An involuntary disconnect keeps the registration and cached projections; explicit
  removal closes the scope and clears credentials, caches, and drafts.

## HTTP authorization vs. socket lifetime

RPC sockets authenticate at upgrade, while HTTP requests pull current credentials from the
[authorization service](../../packages/client-runtime/src/authorization/service.ts). Never tear down
a healthy socket because an HTTP refresh failed—renewal failure belongs to the HTTP operation. Live
sockets whose access token nears expiry renew in place on the same session so open conversations are
not interrupted. Session listings retain unrevoked connected sessions after credential expiry so
active connections stay manageable without extending the credential's lifetime.

## HTTP on RTC routes

An [end-to-end encrypted route](./05_remote.md#end-to-end-encrypted-route) prepares without HTTP
and gains it while its peer's "http" channel is open and, on the page, the Service Worker answers
(see [HTTP channel](./05_remote.md#http-channel)): the supervisor republishes the prepared connection
with HTTP available, so gates that read `preparedHttpAvailable` follow it. `lease.prepared` stays
without HTTP, so host and descriptor checks never go over the channel. While HTTP is off, the
[HTTP helper](../../packages/client-runtime/src/state/environmentHttpAuth.ts) fails at once with
`RemoteEnvironmentHttpUnavailableError` and features label themselves; nothing falls back to a
network address. WebSocket routes open on the channel too (`rtcHttp.webSocket`, no ticket); only
agent HTML on the web stays out, behind `connectionRtcLimited`.

- **The base URL names the app, not the environment.** It is the app's same-origin prefix
  `/__f10/env/<id>/`, so hostname checks read `preparedHostname` (null on RTC) and URL builders keep
  the prefix (`environmentEndpointUrl`). Reading the hostname would call an RTC environment local
  whenever the web app runs on localhost.
- **First-party requests skip the Service Worker.** The HTTP helper and uploads call the route's
  `RtcHttpLink` directly (`FetchHttpClient.Fetch` is the link's `fetch`); only the browser's own
  loads (img, video, frames, downloads) go through the worker. Firefox gives a worker no request body
  stream, so an upload through it would sit whole in memory first.
- **Losing "http" while "rpc" stays up is a connection failure**, so the normal reconnect dials a
  peer with both. A server whose gateway never opens "http" leaves HTTP off without reconnecting.
- Session permissions and client revocation keep their RPC twins (`auth.getSession`,
  `auth.revoke*`): they work whether or not the channel's HTTP is up.

## Transport health and data freshness are separate

- An open socket does not mean the environment is usable. The RPC session waits for initial server
  configuration, and shell and thread subscriptions maintain their own sync state. Never label a
  failed subscription "reconnecting" when the transport is healthy.
- Cached projections stay readable offline, but must never imply a live connection or overwrite
  newer live data on reconnect.
- **Shell snapshots are intentionally partial.** Servers omit idle subagent children and older
  settled threads on demand; left-out rows load via thread-family, shelf, and search queries. A
  missing shell row therefore never proves a thread is deleted—code that deletes data or worktrees
  on absence must verify with the family or server first. Clients commit a cursor after each
  delta, so the shell stream sends a live child row only after every row its walk to a listed
  ancestor meets. Each row keeps its own event's sequence. When the stream cannot show that the
  client holds a chain (a dormant chain wakes, or a resumed stream has not sent it), it sends an
  authoritative snapshot in place of the child. A resumed stream trusts only the root.

## Subscriptions, caching, and mutations

- [Thread detail](../../packages/client-runtime/src/state/threads.ts) separates subscription
  lifetime from cache lifetime: mounted consumers share one live stream (stopping when the last
  unmounts), while a short-lived cache retains state and its replay cursor for fast back navigation.
- Commit cached state and replay cursor together only after an update completes. Cancellation must
  not advance the cursor past applied data, and an old scope must not overwrite a newer scope's
  cache.
- A replay cursor is a sequence number plus the `eventLogId` it came with. A database restored from
  a backup hands out the same numbers again, so a number alone can name a history the server no
  longer has. Keep, save and send the two together; the server answers a pair it does not hold
  with a snapshot.
- Loading a thread nobody is reading must not subscribe to it. The server counts each thread
  subscriber as a viewer and keeps that thread's provider session loaded for it, so a background
  load fetches the bounded snapshot over HTTP
  ([`saveLatestPage`](../../packages/client-runtime/src/state/environmentThreads.ts)).
- A background load writes the saved copy and nothing else. It never installs its page in memory
  and skips a thread that has a reader or a resume snapshot: that state, not the saved copy, seeds
  the next open, and a reader saves it without a sequence check when it leaves, so a page the
  store refused could be written over a newer copy. The store replaces only an absent or older
  copy, or one with another `eventLogId`, checked at the write, because another tab can save in between.
- Attachment bytes travel on their own HTTP request, so a running upload must outlive a lost socket:
  on a link that drops often, an upload that starts over each time never finishes. Only its start
  needs the connection.
- Durable subscriptions follow replacement sessions automatically. Reconnection never auto-replays
  mutations—retry and idempotency belong to each operation.
