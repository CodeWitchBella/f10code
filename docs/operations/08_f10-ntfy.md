# F10 ntfy server

`https://ntfy.f10code.app/` is the default ntfy server of [end-to-end encrypted remote access](../user/remote-access-encrypted.md#ntfy-server) (`DEFAULT_RTC_NTFY_URL` in [`rtc.ts`](../../packages/contracts/src/rtc.ts), `DEFAULT_NTFY_URL` in the gateway's [`store`](../../nix/f10-rtc-native/gateway/src/store/mod.rs)). Environments use it without a token. It runs outside this repo; this is its configuration.

It is open on purpose: every frame is HPKE-sealed and signed and every mailbox id is random, so anonymous read-write on F10's topics gives nobody more than ciphertext, topic names, IP addresses and timing. Everything else is denied.

A device's connection request stays for a minute or two, in memory only, so an environment that is just starting still finds it. ntfy holds the sender's IP address with it. Answers are sent with `cache=no` and never kept, and a restart loses whatever was kept. The [legal page](../../vm-fork/site/legal.html) says the same; change both together.

## Configuration

ntfy 2.39.0 (the version F10's gateway tests run against), behind nginx:

```yaml
base-url: "https://ntfy.f10code.app"
listen-http: "-"
listen-unix: /run/ntfy/ntfy.sock
listen-unix-mode: 432 # 0660
web-root: disable
auth-file: /var/lib/ntfy/user.db # on a tmpfs: there are no accounts
auth-default-access: deny-all
auth-access: # applied at every start
  - "everyone:f10-in-*:rw"
  - "everyone:f10-reply-*:rw"
enable-login: false
enable-signup: false
cache-duration: "1m" # no cache-file, so in memory
attachment-cache-dir: ""
message-size-limit: 4K
behind-proxy: true
proxy-forwarded-header: X-Real-IP
log-level: error
global-topic-limit: 100000
visitor-request-limit-burst: 30
visitor-request-limit-replenish: 10s
visitor-subscription-limit: 30
visitor-topic-creation-limit-burst: 500
```

nginx keeps no access or error log and passes on only `/v1/health` and the paths of `f10-in-` and `f10-reply-` topics. It sets `X-Real-IP $remote_addr`, forwards the WebSocket headers, allows 32 KB of request headers (`large_client_header_buffers 4 32k`: the environment's subscription URL lists every mailbox) and 64 KB bodies, and neither buffers nor times out subscriptions within an hour.

## Limits

The per-visitor limits are the self-hosted values from the user doc. A device's dial costs two requests, and the environment keeps one subscription and publishes one answer per dial, building at most 16 peers at once, so they hold even through a reconnect storm. The environment has no tier here: every answer comes out of its address's budget, which it may share with other environments and phones behind one public address. ntfy derives the daily message limit from the request limit: 8,640 per address. Raise a limit only when its 429s show up.

Lowering the request limit, here or in the user doc, needs the gateway's guest caps ([`limits.rs`](../../nix/f10-rtc-native/gateway/src/signaling/limits.rs)) lowered too: they are what keeps a guest link's holder from using up the environment's budget.

`global-topic-limit` counts every topic of the last hours. Memory is capped at 512 MB: 100,000 topics took up to 274 MB, and 60,000 kept full-size messages 447 MB (100,000 were too many).

With messages in memory, ntfy sometimes answers a request with a 500 ("database table is locked") under load: 3 of 4,111 at 100 requests a second, none at 10. The app sends an offer once more after one, and the gateway subscribes again.

ntfy also caps a topic name at 64 characters (F10's longest is 62), a subscription at 150 topics, and a body at 4,095 bytes (F10 sends at most 4,079).
