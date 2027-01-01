# Remote access

Drive T3 Code from your phone, browser, or another desktop app while your agents run on a host computer or server. The host must stay awake and running while you work.

## Set up the host

- **Desktop host**: [Turn on encrypted connections](./remote-access-encrypted.md#turn-it-on). Closing the desktop app's last window stops its local server unless you turn on **Settings → Labs → Keep running in tray**; then F10 Code keeps running until you choose **Quit** from the tray icon. It needs a desktop with a system tray. For unattended access, install the server instead.
- **Linux server**: It opens no network port; other devices connect end-to-end encrypted. Pair [over SSH](#pair-over-ssh) from the desktop app, which offers to set the server up, or [set it up in a terminal](./remote-access-encrypted.md#set-up-a-linux-server) and run `t3 pair`.
- **Other devices**: Pair each one with the host as described below.

### Name your environments

Environments use their machine's name. To rename one on every device, choose **Rename…** from its menu in **Settings → Environments**, run `t3 environment name "Big Box"` on the host, or set `"environmentName"` in its `userdata/settings.json`. Connected devices show the new name right away.

## Pair a device

F10 Code's apps only connect to other computers end-to-end encrypted. On the host, [create an encrypted pairing link](./remote-access-encrypted.md#pair-a-device), then scan its QR code on the other device, or open the link there (or paste it in **Settings → Environments → Add environment**) and type its code. It works on a LAN, over Tailscale and across the internet. Paired devices stay signed in while active; sessions unused for 30 days must re-pair.

F10 Code refuses a plain address and code, or a pairing link that leads to a plain address, before it sends anything. That includes T3 Code servers, which don't offer encrypted connections: use T3 Code's own apps for those.

### Environments saved with a direct connection

Environments you added by address, including over a LAN or Tailscale, stay in the list but no longer connect. They show **Pair again…**: create an encrypted pairing link on that computer, paste it there and type its code. The new pairing replaces the direct connection. If you don't need the environment any more, remove it from its menu.

### Balance new threads across machines

On web and desktop with 2+ connected machines, enable **Settings → Environments → Load balancing** (per client) to auto-select a host for new threads in shared projects. Set each machine to **Prefer**, **Normal**, **Less often**, or **Manual only**.

## Pair over SSH

In the desktop app, open **Settings → Environments → Add environment → SSH** and enter a host or SSH alias (e.g. `user@example.com`). F10 Code asks the server there for a pairing link over SSH, pairs with it, and from then on connects directly over an [end-to-end encrypted connection](./remote-access-encrypted.md). SSH is only used to pair.

- **F10 Code isn't installed there, or is too old**: the dialog shows the commands to run on the host. F10 Code never installs itself over SSH.
- **Remote access isn't set up there**: a system dialog asks before anything on the host changes. It names the ntfy, STUN and web app servers the host will use, and which of them are copied from this computer, including the ntfy access token if you use one. Settings the host already has are kept. Agreeing also turns on remote access there.
- **Check the host key**: when settings are copied, the dialog shows the fingerprint of the server's host key. Compare it with the one the server prints for `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`: whoever runs the server you reach gets the settings. The dialog also says whether your computer's `known_hosts` lists that key, lists a different one, or trusts a certificate authority that signed it. It doesn't know about other ways SSH may trust a server, such as `SSHFP` records in DNS or Kerberos (GSSAPI).
- **You cancelled**: F10 Code waits 10 seconds before it asks again, and longer if you keep cancelling (30 seconds, then 2 minutes). It pairs with one host at a time.
- **Your SSH config sets `KnownHostsCommand` for the host**: F10 Code can't set up remote access there over SSH, because it needs that option to make sure settings only go to the server you confirmed. Turn remote access on in the host's own settings; pairing over SSH then works.
- **2FA/Duo hosts**: if signing in from the app fails, run `f10 pair` on the host in a terminal and add the link it prints.
- **Environments saved with the old SSH tunnel**: they show **Pair again…**, which pairs them this way and then removes the saved SSH connection. A server the old tunnel started keeps running on the host, and the updated F10 Code can't start until it stops: stop the old F10 server there, or restart that computer. This interrupts work running on that server.

## Browser on a remote environment

In [VM threads](./vm-threads.md), the only threads F10 Code starts, tabs show [the VM's servers](./vm-threads.md#open-a-vms-servers) and are always streamed. They can't be loaded locally or forwarded.

- **Port forwarding (desktop)**: To reach a port of the remote computer itself, type its number in the command palette's **Forwarded ports**. It opens on your own `localhost`.
- **Disable port forwarding**: Turn off **Settings → Sharing & access → Preview tunnel** on the host, or use a [managed policy](./managed-policy.md#other-capabilities).

### Browser host setup

The first server browser tab downloads ~120 MB headless Chromium (shared with [HTML renders](./html-renders.md)). If the host blocks Chrome's sandbox (Ubuntu 23.10+) or lacks its libraries (minimal containers), the tab shows a command to run once on the host. To check a host yourself, run this on it, without `sudo`:

```sh
f10 browser setup
```

It prints the commands that need root; run those. They install an AppArmor profile for Chrome's sandbox, missing libraries and fonts. Never run the T3 server as root (Chrome's sandbox rejects root).

## Link another environment

F10 Code can't link machines yet, so agents on one machine can't work on another, and a thread can't move between machines. You can still connect your apps to several environments and use each one directly.

Links you made earlier stay listed under **Settings → Environments → Linked environments**, but nothing uses them. To remove one, choose **Forget**, or run `t3 environment unlink <environment-id>` (`t3 environment list` shows the IDs). Forgetting a link doesn't contact the other machine, so also revoke it there, in **Settings → Sharing & access**.

## Manage or revoke access

Manage pairing links and active client sessions in **Settings → Sharing & access** or via `t3 auth --help`.

The page covers every environment at once. It lists each client once, with when it last connected to each environment, followed by the pairing links still open. Pick one environment at the top on web and desktop, or in the filter on mobile, to see only that one.

Open a device to revoke it on every environment shown that lists it and that you can manage. **Sign out all other clients** signs out every client except this one and ends unused pairing links. It leaves out computers you reach over an [encrypted connection](./remote-access-encrypted.md): their own page lists their devices and guests.

- **Scoped tokens**: Pass `--scope <scope>` (repeatable) to `t3 pair` or `t3 auth session issue` to restrict permissions (e.g. `orchestration:read`, `source-control:write`, `filesystem:read`, `filesystem:write`, `terminal:operate`). Re-pair with a fresh link to change an existing client's scopes.
- Treat pairing URLs and codes as passwords—never paste them into logs or screenshots.

## Desktop app as a remote only

Switch off **Settings → Environments → Local environment** in the desktop app to run with no local server or incoming connections while continuing to drive remote hosts.

## Troubleshooting

When a machine does not connect, open **Settings → Environments**, select it, and choose **Details**: the first failed check names the cause.
