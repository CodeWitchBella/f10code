# Install T3 Code

T3 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install T3 Code on the machine where your agents will run first.

## Requirements

On Linux, F10 Code supports the latest Fedora and Ubuntu 26.04 or newer. The server and the desktop app run on x86-64 and ARM64. Its Linux builds are made on Ubuntu 26.04, and older distributions such as Ubuntu 24.04 aren't supported.

You need Claude Code or Codex installed and signed in, or [OpenCode](./providers-opencode.md) added in the app, before starting a thread: they are the agents F10 Code runs today. You can launch F10 Code first and set one up from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

F10 Code's server and its `f10` command run on Linux. On Ubuntu, install the [apt package](#ubuntu): the server starts there only with it, not with this script. On Fedora, this installs `f10` to `~/.local/bin`, with no Node or npm needed, and starts the server:

```bash
sudo dnf install git passt squashfs-tools acl
curl -fsSL https://dl.f10code.app/install.sh | sh
f10 service install
```

`f10 service install` turns on lingering, so the server keeps running after you log out. If it can't, or the server still stops at logout, run `sudo loginctl enable-linger "$(id -un)"` ([Troubleshooting](./background-service.md#troubleshooting)).

The script installs the newest Stable release; to follow Nightly, use `curl -fsSL https://dl.f10code.app/install.sh | F10CODE_CHANNEL=nightly sh`, or run `f10 update --channel nightly` afterwards. To install one version, use `curl -fsSL https://dl.f10code.app/install.sh | T3CODE_VERSION=<ver> sh`. The script checks its downloads against checksums from the same server, dl.f10code.app. That catches a damaged download, not files someone replaced on that server. Signatures are checked only later, when the gateway [updates itself](#what-the-linux-servers-fence-changes).

There is no F10 Code for macOS or Windows; `t3.codes/install.sh` and `npx t3` install upstream's T3 Code.

These docs come from T3 Code, and many pages still write `t3` for the command. With F10 Code, type `f10`.

| Task                          | Command                                                                  |
| ----------------------------- | ------------------------------------------------------------------------ |
| Start server in this terminal | `f10` (or `f10 ./my-project`)                                            |
| Connect another device        | `f10 pair` ([Remote access](./remote-access.md))                         |
| Run in the background         | `f10 service install` ([Background service](./background-service.md))    |
| Update                        | `f10 update` (with apt, see [Ubuntu](#ubuntu))                           |
| Reclaim database space        | `f10 doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `f10 uninstall`                                                          |

If `f10` reports a server is already running, connect with `f10 pair` or pass a separate `--base-dir`. Run `f10 --help` for all commands.

## Desktop app

F10 Code's desktop app is a Flatpak for Linux on x86-64 and ARM64, from its own repository. [Flatpak](./flatpak.md) has the install commands and what the sandbox does and doesn't do. F10 Code has no AppImage, desktop `.deb`, macOS or Windows app. The T3 Code packages in Homebrew, winget, Scoop, the AUR and nixpkgs are upstream's, not F10 Code's.

### Ubuntu

On Ubuntu 26.04 or newer, F10 Code's apt repository has the server, `f10code-server`, on x86-64 and ARM64, for a machine you reach from F10 Code's apps. It doesn't start on its own: run `f10 service install` as the user it should run as, which starts it as that user's systemd user service. It doesn't update itself, and `f10 update` only says so. To update it, run `sudo apt update && sudo apt install --only-upgrade 'f10code-*' && f10 service restart`; `sudo apt upgrade` works too, but the running server stays on the old version until `f10 service restart`. The desktop app is the [Flatpak](./flatpak.md). Agents run only in [VM threads](./vm-threads.md#isolated-vms-on-ubuntu), so the package brings the launcher they need, `f10code-vm-launcher`, of the same version.

```bash
sudo curl -fsSLo /etc/apt/sources.list.d/f10code.sources https://dl.f10code.app/apt/stable.sources
sudo apt update && sudo apt install f10code-server
```

The first command adds the repository together with the key that signs it. If that key ever changes, the new one arrives with an ordinary update. For the Nightly track, use `nightly.sources` instead of `stable.sources`. Nightly is about a week ahead, so to go back from Nightly to Stable, run the first command with `stable.sources` again and `sudo apt update`, then either wait until Stable passes your version or downgrade with `sudo apt install --allow-downgrades f10code-server=<version> f10code-vm-launcher=<version>`, where `apt policy f10code-server` lists the versions.

**After a downgrade the server may not start.** An older version refuses settings that a newer one wrote, because it would lose some of them. `f10 service restart` and `f10 service status` then say that `gateway.json` "was written by a newer version of F10 Code", and nothing is changed. Either install the newer version again, or start over with new remote access settings: move `~/.f10/gateway/gateway.json` to another folder, then run `f10 service restart`. Starting over gives this machine new keys, so you set up remote access again and pair every device again. Projects and threads aren't in that file. The same applies to a server installed with `install.sh`.

The repository used to have the desktop app as the `f10code` package. It gets no more updates: remove it with `sudo apt remove f10code` and install the [Flatpak](./flatpak.md).

### What the Linux server's fence changes

F10 Code's server on Linux (`f10code-server`, or the archive from `install.sh`) starts only under its gateway, `f10-gateway`, which runs it in its own user, network and mount namespaces. Remote apps reach it only through the gateway. Things to know:

- **The server's own programs can't use some host tools.** `sudo`, `ping`, rootless `podman` and `fusermount` (sshfs, AppImages) fail inside the server, so also in [MCP servers you allow in VM threads](./vm-threads.md#mcp-servers).
- **Linked systemd folders show a warning.** If `~/.config`, `~/.config/systemd` or another systemd unit folder is a symbolic link (a dotfile manager's, say), the server still starts, but `f10 status` and **Settings → Sharing & access** warn (`fence_linked_dir`): the server could swap that link to add a unit. Replace it with a real folder.
- **On Ubuntu, the package lifts a restriction for every user.** Ubuntu lets unprivileged programs create user namespaces only under an AppArmor profile that allows it. `f10code-server` installs one for `/usr/lib/f10code-server/f10-gateway`, and anything that program starts inherits it. So once the package is installed, any local user can create user namespaces through it.
- **The gateway updates itself.** On a server installed with `install.sh`, `f10 update` updates the server, then the gateway replaces itself with the release's, after checking its signature. If the new gateway doesn't work, the old one comes back. Gateways from before F10 Code's releases were signed can't do this: `f10 update` and `f10 status` then say the gateway is older than the release and print the commands: run the installer again (`curl -fsSL https://dl.f10code.app/install.sh | sh` installs the newest release on your track, or the one in `T3CODE_VERSION`), then `f10 service restart`. If you set `T3CODE_HOME` or `T3CODE_INSTALL_BIN_DIR` when you installed, set them again. Settings, paired devices and threads stay. After going back to an older version, or from Nightly to Stable, keep the gateway you have: a newer one works with an older server.
- **Webhooks are off until you turn them on.** The server listens only inside its fence, so the gateway takes webhook deliveries for it, at an address you set. See [Let webhooks in](./project-settings.md#let-webhooks-in).
- **Fedora: a crash can leave pasta running.** If the gateway is killed or crashes outside its systemd service, its `pasta` network helper keeps running until the gateway starts again, which stops it.
- **Old desktop installs stop updating.** AppImages and the old `f10code` desktop `.deb` get no more updates. An AppImage shows an update error on every check (`ERR_UPDATER_NO_FILES_PROVIDED`). Move to the [Flatpak](./flatpak.md).

## Android app

The F10 Code app for Android controls agents that run on your computer or server. It needs a phone with a 64-bit ARM processor, which nearly all have. There is no iPhone app: on an iPhone, use the [web app](./remote-access-encrypted.md#web-app). The T3 Code apps in the App Store and on Google Play are upstream's, not F10 Code's.

To install the APK:

1. On your phone, open [f10code.app/#android](https://f10code.app/#android), or scan the QR code in **Settings → About → Mobile app** on your computer.
2. Tap **Download the APK**, then open the downloaded file.
3. The first time, Android says your browser may not install apps. Tap **Settings**, turn on **Allow from this source**, and go back. You can turn it off again afterwards.
4. Tap **Install**, open **F10 Code**, and [pair it with your computer](./remote-access-encrypted.md#mobile).

The APK's version can be older than the current one: the app installs most updates itself after you open it. See [Mobile updates](./updating.md#mobile-updates).

To install it from Google Play instead, join the closed test. Use the Google account your phone's Play Store uses for every step:

1. [Join the testers group](https://groups.google.com/g/f10code-testers).
2. [Become a tester](https://play.google.com/apps/testing/app.f10code.mobile).
3. [Install F10 Code from Google Play](https://play.google.com/store/apps/details?id=app.f10code.mobile). If it can't find the app, try again in a few hours.

Stay in the test for at least two weeks if you can: Google lets the app out to everyone only after 12 people have.

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers**, select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**. The mobile app lists each account once for all your environments: tap one, then an environment, to turn it on, sign in, or change its settings and environment variables. **Add provider** adds another account or provider to the environments you choose. If Codex, Claude or Antigravity is missing on an environment, you can install it there as you sign in. The same page updates a provider that is behind, or shows the command to run when T3 Code can't update that installation. Only Claude, Codex and OpenCode run agents in F10 Code today; the other providers come from T3 Code and can't run threads.

| Provider           | Install and authenticate                                                                                                                | Guide                                     |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Add it in **Settings → Providers → Add provider → More agents**, then sign in on its page. Nothing to install.                          | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.   | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Only [OpenCode](./providers-opencode.md) of it runs in F10 Code so far.                                                                 | [ACP](./providers-acp.md)                 |

- **Command**: If a CLI isn't on the server's `PATH` (common with version managers), set **Command** in the provider's settings.
- **Updates**: Select an outdated provider and click **Update** (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts or API keys (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during T3 Code's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
T3CODE_CODEX_PROBE_TIMEOUT_MS=60000 T3CODE_CLAUDE_PROBE_TIMEOUT_MS=60000 t3 serve
```

| Provider     | Environment variable                   |
| ------------ | -------------------------------------- |
| Codex        | `T3CODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `T3CODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `T3CODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `T3CODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `T3CODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `T3CODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `T3CODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `T3CODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `T3CODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `T3CODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how T3 Code works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating T3 Code](./updating.md): keep apps, servers, and providers up to date.
