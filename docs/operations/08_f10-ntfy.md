# F10 ntfy server

`https://ntfy.f10code.app/` is the default ntfy server of [end-to-end encrypted remote access](../user/remote-access-encrypted.md#ntfy-server) (`DEFAULT_RTC_NTFY_URL` in [`rtc.ts`](../../packages/contracts/src/rtc.ts), `DEFAULT_NTFY_URL` in the gateway's [`store`](../../nix/f10-rtc-native/gateway/src/store/mod.rs)). Environments use it without a token. It runs outside this repo; this is its configuration.

It is open on purpose: every frame is HPKE-sealed and signed and every mailbox id is random, so anonymous read-write on F10's topics gives nobody more than ciphertext, topic names, IP addresses and timing. Everything else is denied. No messages are stored, so nothing outlives delivery.

## Configuration

ntfy 2.38.4 (the version F10's gateway tests run against), behind a TLS proxy:

```yaml
auth-file: /var/lib/ntfy/user.db
auth-default-access: deny-all
cache-duration: "0"
attachment-cache-dir: ""
enable-login: false
enable-signup: false
message-size-limit: 4K
behind-proxy: true
visitor-request-limit-burst: 30
visitor-request-limit-replenish: 10s
visitor-subscription-limit: 30
visitor-topic-creation-limit-burst: 500
visitor-message-daily-limit: 2000
```

```sh
ntfy access everyone 'f10-in-*' read-write
ntfy access everyone 'f10-reply-*' read-write
```

The proxy keeps no access log, allows 32 KB of request headers (the environment's subscription URL lists every mailbox) and neither buffers nor times out long-lived subscriptions.

## Limits

These are the self-hosted values from the user doc, except one. A device dial costs about three requests, and the environment keeps one subscription and publishes one answer per dial, building at most 16 peers at once, so the request and subscription limits hold even through a reconnect storm. The daily message limit is raised from 500 because the environment has no tier here: every answer comes out of its address's budget, which it may share with other environments and phones behind one public address. Raise another limit only when its 429s show up.

Lowering the request or daily limits, here or in the user doc, needs the gateway's guest caps ([`limits.rs`](../../nix/f10-rtc-native/gateway/src/signaling/limits.rs)) lowered too: they are what keeps a guest link's holder from using up the environment's budget.

ntfy also caps a topic name at 64 characters (F10's longest is 62), a subscription at 150 topics, and a body at 4,095 bytes (F10 sends at most 4,079).
