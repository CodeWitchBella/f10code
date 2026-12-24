# Remote access

Drive T3 Code from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## Set up the host

- **Desktop host**: [Turn on encrypted connections](./remote-access-encrypted.md#turn-it-on). Closing the desktop app's last window stops its local server; for unattended access, install the server instead.
- **Linux server**: It opens no network port; other devices connect end-to-end encrypted. Pair [over SSH](#pair-over-ssh) from the desktop app, which offers to set the server up, or [set it up in a terminal](./remote-access-encrypted.md#set-up-a-linux-server) and run `t3 pair`.
- **Server on macOS or Windows**: Run `t3 up` (or `t3 up --lan --yes` for non-interactive scripts). Check status with `t3 status [--json]`.
- **Other devices**: Pair each one with the host as described below.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

## Pair over a LAN or private network

F10 Code's Linux releases open no network port, so they have no LAN or Tailscale address to pair with. Use an [encrypted connection](./remote-access-encrypted.md), which also works on a LAN and over Tailscale. This section is for servers on macOS or Windows.

- **Server on macOS or Windows**: Run `t3 up --lan` (background service) or `t3 serve --lan` (foreground), then run `t3 pair` to generate a QR code / pairing URL.
- **Hosted web app (`app.t3.codes`)**: Requires an HTTPS endpoint, such as Tailscale HTTPS. For plain HTTP on a LAN, open the direct pairing URL in a local browser or pair from the desktop/mobile app. For custom CAs on Android, install the CA certificate in Android security settings.
- **Session lifetime**: Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

### Reach one machine several ways

A host can have multiple routes (LAN, Tailscale, VPN, public URL). T3 Code automatically learns LAN and Tailscale routes when network access is enabled, connects over the fastest working route, and switches back to higher-priority routes when you return home. On Android, connections follow the saved order. Reorder or add routes in **Settings → Environments** (**Add route**).

### End-to-end encrypted connections

To connect without trusting the network in between, pair the device over an encrypted WebRTC connection signaled through an ntfy server: F10's by default, or your own. See [End-to-end encrypted remote access](./remote-access-encrypted.md) (experimental).

### Tailscale HTTPS

Join both devices to a tailnet with [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates) enabled (on Linux, grant [operator permission](https://tailscale.com/docs/reference/troubleshooting/linux/linux-operator-permission)).

- **Server on macOS or Windows**: Run `t3 serve --tailscale-serve` or `t3 pair --tailscale` (use `--tailscale-serve-port` if 443 is taken; remove with `tailscale serve --https=443 --set-path=/ off`).

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Pair over SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). F10 Code asks the server there for a pairing link over SSH, pairs with it, and from then on connects directly over an [end-to-end encrypted connection](./remote-access-encrypted.md). SSH is only used to pair.

- **F10 Code isn't installed there, or is too old**: the dialog shows the commands to run on the host. F10 Code never installs itself over SSH.
- **Remote access isn't set up there**: a system dialog asks before anything on the host changes. It names the ntfy, STUN and web app servers the host will use, and which of them are copied from this computer, including the ntfy access token if you use one. Settings the host already has are kept. Agreeing also turns on remote access there.
- **Check the host key**: when settings are copied, the dialog shows the fingerprint of the server's host key. Compare it with the one the server prints for `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`: whoever runs the server you reach gets the settings. The dialog also says whether your computer's `known_hosts` lists that key, lists a different one, or trusts a certificate authority that signed it. It doesn't know about other ways SSH may trust a server, such as `SSHFP` records in DNS or Kerberos (GSSAPI).
- **You cancelled**: F10 Code waits 10 seconds before it asks again, and longer if you keep cancelling (30 seconds, then 2 minutes). It pairs with one host at a time.
- **Your SSH config sets `KnownHostsCommand` for the host**: F10 Code can't set up remote access there over SSH, because it needs that option to make sure settings only go to the server you confirmed. Turn remote access on in the host's own settings; pairing over SSH then works.
- **2FA/Duo hosts**: enable SSH `ControlMaster` in `~/.ssh/config` and open a terminal SSH session first.
- **Environments saved with the old SSH tunnel**: they show **Pair again…**, which pairs them this way and then removes the saved SSH connection. A server the old tunnel started keeps running on the host, and the updated F10 Code can't start until it stops: stop the old F10 server there, or restart that computer. This interrupts work running on that server.

## Browser on a remote environment

[VM threads](./vm-threads.md), the only threads F10 Code starts, can't open browser tabs yet.

Browser tabs belong to the host environment so you and your agents share them from any device.

- **Streaming & local loading**: Web and mobile stream tabs from the host. In the desktop app, tabs you open for a remote environment load locally while routing `localhost` requests to the host over the **preview tunnel** (so element picker and annotations work locally).
- **Port forwarding (desktop)**: Forward any remote host port to your local `localhost` via the thread's **Servers** list or **Forwarded ports** in the command palette (`Cmd/Ctrl-click` forwards and opens in your browser).
- **Open on this device (mobile)**: Tap **Open on this device** on a streamed `localhost` tab or long-press a `localhost` link in chat for native touch scrolling.
- **Disable preview tunnel**: Turn off **Settings → Sharing & access → Preview tunnel** on the host (or via [managed policy](./managed-policy.md#other-capabilities)) to disable port forwarding and **Open on this device** (streamed tabs continue working).
- **Take control**: Click **Take control** before typing into an agent's tab, and release control when done.
- **Local servers**: T3 Code lists listening ports from your terminals and agents as `http://localhost:<port>` (set a script's **Preview URL** for HTTPS or subpaths). Disable discovery with `T3CODE_PORT_DISCOVERY=0`.

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). If the host blocks Chrome's sandbox (Ubuntu 23.10+) or lacks its libraries (minimal containers), the tab shows a command to run once on the host. To check a host yourself, run this on it, without `sudo`:

```sh
f10 browser setup
```

It prints the commands that need root; run those. They install an AppArmor profile for Chrome's sandbox, missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root); if sandboxing is impossible on your host, set `T3CODE_SERVER_BROWSER_SANDBOX=0` in the server environment and restart.

## Link another environment

F10 Code can't link machines yet, so agents on one machine can't work on another, and a thread can't move between machines. You can still connect your apps to several environments and use each one directly.

Links you made earlier stay listed under **Settings → Environments → Linked environments**, but nothing uses them. To remove one, choose **Forget**, or run `t3 environment unlink <environment-id>` (`t3 environment list` shows the IDs). Forgetting a link doesn't contact the other machine, so also revoke it there, in **Settings → Sharing & access**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair`, `t3 auth pairing create`, or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`). On Linux, `t3 auth pairing create` is refused: use `t3 pair`. Re-pair with a fresh link to change an existing client's scopes.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server, WSL backend, or incoming connections while continuing to drive remote hosts (if a local background service uses the same T3 home, **Open in** still works locally).

## Troubleshooting

When a machine does not connect, open **Settings → Environments**, select it, and choose **Details**: the first failed check names the cause. See [Outside agents](./outside-agents.md) for MCP connections.
