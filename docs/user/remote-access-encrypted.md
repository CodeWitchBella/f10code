# End-to-end encrypted remote access

**Experimental.** Connect a device to your computer over a WebRTC connection that is encrypted from end to end. The device and the computer find each other through an [ntfy](https://ntfy.sh) server, by default one the F10 team runs, but they only pass it sealed, signed messages: ntfy can't read them, change them, or pair a device. Once connected, the app's traffic goes directly between the two, never through ntfy.

Use it when you want remote access without trusting the network or a relay in between. It's the only way to reach F10 Code's Linux releases from another device. [How remote access works](https://f10code.app/remote) explains it with pictures.

## What works today

- **Clients**: the desktop app, the web app ([ours](#web-app) or one you host yourself), and the Android app (see [Mobile](#mobile)). Not `app.t3.codes`.
- **Browsers**: Browsers that can report the connection's certificate, such as Chromium-based browsers and current Firefox, also check it against the computer's signed answer. Browsers that can't, such as older Safari, rely on their own certificate check. Files and media load through a service worker that the app installs the first time you connect this way; where a browser can't run one (some private windows, for example), files, browser previews and voice are marked unavailable instead.
- **Features**: threads, chat, terminals, settings, and everything else that runs over the app's live connection. Also images and attachments, file previews and downloads, uploads, pull request diffs, older messages in long threads, Sharing & access, browser previews, voice input and read aloud, and the device hub, and in the desktop app port forwarding, HTML renders and HTML file previews. Some features aren't available yet: HTML renders and HTML file previews in the web app, MCP apps, and device streams that only offer WebRTC (most simulators stream another way and work). The app marks each of them as not available over this end-to-end encrypted connection.
- **Networks**: it works when the device can reach the computer directly: on the same LAN, over Tailscale, or over public IPv6 or a reachable public IPv4 address. With a [STUN server](#stun-server) (on by default) it also works when both sides are behind their own home router, as long as each router keeps one public address and port per connection. It does not work behind carrier-grade or "symmetric" NAT (common on mobile networks and some corporate networks) or where outbound UDP is blocked: that needs a relay (TURN), which is not supported yet.

## ntfy server

**ntfy server** in Settings starts as `https://ntfy.f10code.app/`, an open ntfy server the F10 team runs. It needs no account or token. It relays only sealed, signed messages, so it can't read your signaling or pair a device, but it sees the public IP addresses of the computer, its devices and its [guests](./guest-links.md), the topic names they use, and when they connect.

When a device connects or pairs, ntfy keeps its encrypted request, together with the IP address it came from, so that a computer that is just starting still finds it. F10's server keeps it for a minute or two, in memory only. Any other server keeps it as long as its own `cache-duration` says, which is 12 hours unless its owner changed it. The computer's answers are passed on and not kept.

If you'd rather not rely on it, host your own (below) and enter its URL; **Use default** puts F10's back.

F10's server limits requests per IP address. Devices behind the same public address (an office, or a mobile carrier's shared address) share that budget, so many devices connecting at once from one network can hit ntfy's rate limit. Your own server with a token for the computer avoids that.

## Host your own ntfy server

You need ntfy 2.38 or later, reachable over HTTPS (plain HTTP is accepted only on `localhost`). Put it behind a TLS reverse proxy and use this `server.yml`:

```yaml
auth-file: /var/lib/ntfy/user.db # users and access rules; keep it on persistent storage
auth-default-access: deny-all
cache-duration: "1m" # keep requests for a computer that is just starting; without cache-file, in memory only
attachment-cache-dir: "" # no attachments
enable-login: false
enable-signup: false
message-size-limit: 4K
behind-proxy: true # set proxy-forwarded-header to what your proxy sends
visitor-request-limit-burst: 30
visitor-request-limit-replenish: 10s
visitor-subscription-limit: 30
visitor-topic-creation-limit-burst: 500
```

These are starting points. What they mean in practice:

- **`cache-duration`**: with `"0"` nothing is kept and everything still works, but a computer that is just starting misses the request and is reached only at the device's next try. ntfy's own default is 12 hours, and it would keep the requests, and the IP addresses they came from, that long.
- **`visitor-subscription-limit`** counts open connections per IP address, not topics. Your computer keeps one connection for all its mailboxes, and each device opens one briefly while it connects.
- **`visitor-topic-creation-limit-burst`** caps how many new topics one IP address can create; it refills at one per minute. An app uses one reply topic per computer until it restarts or its page is reloaded, and a new one for each pairing try. Once the limit is used up, connections and pairing fail for every device on that IP address until it refills, so many devices behind one address need more than ntfy's default of 100.
- **The request limits are per IP address** for devices. Your computer's user gets its own tier (below), so its requests count against that user, not its address, with higher limits: devices on the same network, or someone posting junk to a pairing mailbox, can't use up the budget it answers from. **Test** in Settings sends several requests, so running it a few times in a row can still hit a limit: the app then says ntfy's rate limit was hit; try again later.
- **At most 150 mailboxes.** Your computer listens to every mailbox in one subscription: one per paired device, device revoked in the last 30 days, open pairing link, and open [guest link](./guest-links.md). ntfy refuses a subscription of more than 150, and then none of them work. The subscription's URL names them all, 40 to 64 characters each, so nginx's default 8 KB header buffer can run out from about 120; raise `large_client_header_buffers` if you have that many.

Then let anyone post to mailboxes and read their own reply topics, and give each computer its own user, on the environment tier, and token:

```sh
ntfy access everyone 'f10-in-*' write-only
ntfy access everyone 'f10-reply-*' read-only
ntfy tier add --ignore-exists --name="F10 environment" --message-limit=20000 --reservation-limit=0 f10-environment
ntfy user add --role=user f10-<prefix>
ntfy user change-tier f10-<prefix> f10-environment
ntfy access f10-<prefix> 'f10-in-<prefix>-*' read-only
ntfy access f10-<prefix> 'f10-reply-*' write-only
ntfy token add f10-<prefix>
```

ntfy derives a tier's request limits from its message limit: with 20,000 messages a day, the computer can send 1,000 requests at once and gets one more about every 2 seconds, against 30 and one every 10 seconds for everyone else. `<prefix>` is the computer's topic prefix. **ntfy server setup** in that computer's settings shows these commands with its prefix filled in, so you can copy them from there.

## Turn it on

On the computer you want to reach, open **Settings → Sharing & access** and find **End-to-end encrypted remote access**:

1. Turn on **Allow encrypted connections**.
2. Keep the default **ntfy server**, or enter your own server's URL and the **ntfy token** from `ntfy token add`. Keep the suggested **Topic prefix** unless you already set up your ntfy with another one.
3. Keep the default **Web app URL**, or enter the address of a web app you host yourself. It must be HTTPS (or `localhost`). Pairing links open there ([Web app](#web-app)).
4. Under **Test signaling**, choose **Test**. Each check should pass; a failed one names what ntfy refused, such as a missing permission or, with a token, an anonymous user that can read mailboxes. Without a token the computer reads and writes as anyone, so **Test** skips the checks that others are kept out. It also says whether the server keeps requests for a computer that is just starting; one that doesn't still works. **Test** works even before you turn encrypted connections on.

Changing these settings needs access-management permission on that computer. Turning off **Allow encrypted connections** closes every encrypted connection to it right away.

The first time you turn it on, the computer downloads a small helper (about 10 MB) from dl.f10code.app that handles the encrypted connections, so it needs internet access once. Encrypted connections work on Linux computers only, on x86-64 or ARM64.

**Resolve local network names (mDNS)** is on by default: browsers hide LAN addresses behind random `.local` names, and the computer sends multicast DNS queries on its network to resolve them. Turn it off if you don't want that traffic; connections then rely on the device reaching the computer first, which still works on a LAN, a tailnet or a public address.

## Web app

Pairing links open in a browser at the **Web app URL**. It starts as the web app the F10 team hosts: `https://app.f10code.app`, or `https://nightly.f10code.app` if the computer runs Nightly. The two are separate sites, so a browser paired in one has to be paired again in the other. If you change the computer's track, **Use default** picks that track's address.

A web app is only as trustworthy as whoever serves it: they could change it to act as the browsers paired there. We serve ours as plain files and can't see your connections, but you have to trust us, and our hosting provider, not to change it against you. If you'd rather not, use the desktop or Android app, which take the same pairing links without the web app, or host the web app yourself and enter its address.

Ours works only with the default ntfy server. With your own ntfy server, host the web app too.

## STUN server

Two devices behind their own routers can't reach each other until each learns the public address its router gives it. A STUN server tells them: both the computer and the device ask it each time they set up a connection (twice when the device first learns which STUN server the computer uses), then try each other's public addresses directly. Your traffic never goes through it.

**STUN server** in the same settings section holds its address as `stun:host` or `stun:host:port`. The default, `stun:stun.f10code.app:443`, is run by the F10 team and keeps no logs. Whichever server you use sees the public IP addresses of the computer, its devices and its guests, and when they connect, nothing inside the connection, which stays end-to-end encrypted. Empty the field for no STUN at all: devices then connect only over a LAN, Tailscale or a public address. **Use default** puts the default back. Paired devices pick up a change the next time they connect.

To run your own, any STUN server works. With coturn 4.18 or later, pinned by digest because its images are not signed:

```ini
# /etc/coturn/turnserver.conf: STUN only, no relay, no logs
stun-only
no-auth
listening-port=3478
no-tcp
no-tls
no-cli
fingerprint
no-stdout-log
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

Open UDP port 3478 and enter `stun:your-host:3478`. Use host networking: port publishing in rootless podman or Docker rewrites the source address, and the server would then report the wrong public address.

## Set up a Linux server

A server installed from the terminal has remote access off. The easiest way to turn it on is to [pair over SSH](./remote-access.md#pair-over-ssh) from the desktop app, which asks first and then copies its settings.

To do it on the server, start the background service (`f10 service install`) and run `f10 pair`. It names the servers devices will find this machine through and asks whether to turn on remote access. If you agree, it prints a QR code, and a pairing link with its code. The link opens in the [F10 team's web app](#web-app). If you use your own ntfy server, it first asks for the address of the web app you host. It keeps every setting you already changed, so set your own ntfy or STUN server first if you don't want the default ones.

If you say no, or run it from a script, nothing changes: it lists what is missing and the commands that set it, with this server's own paths. Then run `f10 pair` again.

## Pair a device

1. On the computer, open **Settings → Sharing & access** and, under **End-to-end encrypted remote access**, choose **Pair a device…**. It is available once signaling is live. Pick the device's access, choose **Create link**. It shows a QR code, and below it the link and its code. On a Linux server without the app, run `t3 pair` ([set it up](#set-up-a-linux-server) first).
2. On the device, either scan the QR code, or open the link in a browser and type the code. To use the desktop app, choose **Open in the desktop app** on that page (on Linux, where the app runs), or paste the link into **Settings → Environments → Add environment** in the app, and type the code there if it asks for one. On a phone, use the app instead ([Mobile](#mobile)). If the link's web app is a server page you aren't signed in to, sign in there first, or use the desktop app.
3. Check the device name and confirm. Pairing can take up to half a minute. It is done once the computer's signed answer arrives: the device saves the computer and then connects, so a network path that doesn't work shows as a connection problem on the saved computer, not as a failed pairing.

To pair a device again, for example after it was removed, open a new link the same way. If the device already has an encrypted pairing for that computer, it asks before replacing it; the computer's other routes are kept. The old pairing normally ends once the new one has connected. If the computer restarts in between, runs an older F10 Code, or the device has lost its old keys, the old entry stays in the computer's list until you revoke it there or it has gone unused for 30 days.

**Open in the desktop app** fills in the link, and nothing is paired until you confirm. If you scanned the QR code, the code is filled in too; otherwise you type it in the app. If nothing opens, the app isn't installed on that computer. Any website can open such a link, so don't continue with one you didn't ask for: it adds someone else's computer to your app.

The link alone can't pair a device: it also takes the code. Don't send the two together, because anyone who has both can pair. The QR code includes the code, so don't share a picture of it. A link works once and expires like other pairing links.

If pairing gets no answer after you typed the code, the code may be wrong: check it and try again with the same link. The code alone isn't enough either, because the link is what tells the device which computer to trust.

A paired device stays paired as long as it connects at least once every 30 days. Its keys live in that app or browser: clearing the browser's site data, or opening the desktop app from a different frontend, means pairing again.

## Mobile

The [Android app](./install.md#android-app) connects over encrypted connections too. There is no iPhone app.

**Pair** in the app: open **Add environment**, then scan the QR code from **Pair a device…** or paste the link and type its code. Opening a link to [our web app](#web-app) on the phone, for example from a chat, opens the app with the link filled in. You type the code, and nothing is paired until you confirm. If it opens in the browser instead, or your link goes to a web app you host yourself, paste it in the app. Don't confirm a link you didn't ask for: it adds someone else's computer to your app. A link from **Pair a device…** expires after five minutes; if pairing gets no answer and the code is right, create a new one.

**What works**: threads, chat and terminals; images, attachments, file previews and downloads, video and audio (with seeking), PDFs, EPUB books, uploads, HTML renders, read aloud, and live browser previews, except uploading files to a page or downloading from it. HTML files and attachments run their scripts and keep their styles, but can't load anything from the network or open files other than the ones next to them; a link in one opens only when you tap it. That needs Android System WebView 152 or newer (update it in Google Play). With an older one they show as plain pages, without scripts, styles or working links.

**What doesn't**: port forwarding, the device hub, and MCP apps are marked not available over this end-to-end encrypted connection. Files load from inside the app only, so **Open in browser** isn't offered for them; use **Save** or **Share** to get a file out.

**Networks**: the app connects again by itself when you switch between Wi-Fi and mobile data, and when you come back to it after it was in the background; it doesn't connect while in the background. Mobile networks often put phones behind carrier-grade or symmetric NAT, which blocks direct connections, and there is no relay to fall back on. If it fails on mobile data, use the same Wi-Fi as the computer, a VPN that reaches it such as Tailscale, or public IPv6 on the computer's network.

**If the computer removes this phone**, the app says so. Choose **Pair again** to scan or paste a new link, or **Remove** to delete the environment and its keys from the phone.

**Keys stay on this phone.** They are kept in the phone's secure storage, left out of backups and device-to-device transfers, and never leave the app. Moving to a new phone, restoring a backup, clearing the app's data, or uninstalling the Android app means pairing again.

## Manage devices

Encrypted devices appear in **Settings → Sharing & access** with an **End-to-end encrypted** badge. Revoking one ends its connection immediately.

Removing a computer from a device also removes the device from that computer's list, if they are connected at that moment. If they aren't, the app tells you, and the device stays in the list until you revoke it there or it has gone unused for 30 days.

For 30 days after you revoke a device (or until its pairing would have expired anyway), your computer tells it that it was removed when it tries to connect: the device shows "This device was removed from … Pair again." and stops retrying, with **Pair again…** and **Remove from this device…** under **Details**. To keep ntfy traffic low your computer answers a removed device at most three times a day. After that, or after the 30 days, the device just gets no answer.

The topic prefix can't change while any encrypted device is paired or a [guest link](./guest-links.md) is active, because their mailboxes depend on it. Revoke them first, change the prefix and ntfy permissions, then pair them again. Changing the prefix also revokes every open pairing link, since each names a mailbox under the old prefix, and devices you removed earlier stop getting the "removed" notice.

## Troubleshooting

- **"… did not answer"**, **"… didn't answer. It may be offline, or this device may have been removed."** or **"The signaling server … relayed the pairing link, but … did not answer"**: the computer is off, its signaling is not live (the status line in its Settings, or `f10 status` there, says why), the device was removed more than 30 days ago, the pairing link expired or was already used, or the pairing code was mistyped.
- **"Nothing was paired, and the pairing link or code still works"**: this device can't save the pairing, and the rest of the message says why. The desktop app needs a running, unlocked keyring, such as GNOME Keyring or KWallet. Fix it, then use the same link again before it expires.
- **"This device was removed from …"**: the device was revoked on that computer. Pair it again with a new link, or remove the computer from this device.
- **"Received … answers that failed verification"**: something else answered in the device's name, or the device's clock is far off. Check the time on both machines.
- **"Could not open the encrypted connection … both networks may block direct connections"**: ntfy worked, but the two can't reach each other directly, or the connection could not be verified against the computer's signed answer. Check that a STUN server is set, or that they share a LAN, a tailnet, or a reachable public address. One side behind carrier-grade or symmetric NAT (a phone hotspot, for example) needs a relay, which is not supported yet. If they share a network and it keeps failing, something on the network may be intercepting the connection.
- **"The signaling server … could not be reached, or is rate-limiting this device"**: check the ntfy URL from the device, including its TLS certificate. A browser can't always tell a rate limit from an unreachable server, so if other devices on the same network connect often, try again later.
- **"ntfy rate limit hit"**: this device used up its ntfy requests, or shares an address with devices that did. The app waits at least a minute before dialing again; Retry dials at once. Any reason shown after "Before that:" is why the earlier connections failed.
- **Direct** or **Via NAT traversal** next to the encrypted route in **Settings → Environments → Routes**: how the connection in use found its path. Via NAT traversal means it used the addresses the STUN server reported.
- **"Encrypted transport could not start"** in the status line: the computer could not download or run the helper. Check that it can reach dl.f10code.app; it keeps retrying while encrypted connections are on.
- **"Encrypted connections need a Linux server"** in the status line: the computer F10 Code runs on isn't Linux on x86-64 or ARM64, so it has no helper. Pairing stays off there.
- **"This client is not supported by this server" or "requires a newer server"**: the app and the computer run incompatible versions. Update the side the message names.
