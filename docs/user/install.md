# Install T3 Code

T3 Code runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install T3 Code on the machine where your agents will run first.

## Requirements

On Linux, F10 Code supports the latest Fedora and Ubuntu 26.04 or newer. The server runs on x86-64 and ARM64, the desktop app on x86-64 only. Its Linux builds are made on Ubuntu 26.04, and older distributions such as Ubuntu 24.04 aren't supported.

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch T3 Code first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `t3` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://t3.codes/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://t3.codes/install.ps1 | iex
```

Set `T3CODE_CHANNEL=nightly` for nightly builds or `T3CODE_VERSION=<ver>` to pin a version. To try once without installing, run `npx t3@latest` (requires Node.js; always runs the latest stable release).

| Task                          | Command                                                                 |
| ----------------------------- | ----------------------------------------------------------------------- |
| Start server and open web app | `t3` (or `t3 ./my-project`)                                             |
| Start server without browser  | `t3 serve`                                                              |
| Connect another device        | `t3 pair` ([Remote access](./remote-access.md))                         |
| Run in the background         | `t3 service install` ([Background service](./background-service.md))    |
| Update                        | `t3 update` (with apt, see [Ubuntu](#ubuntu))                           |
| Reclaim database space        | `t3 doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `t3 uninstall`                                                          |

If `t3` reports a server is already running, connect with `t3 pair` or pass a separate `--base-dir`. Run `t3 --help` for all commands.

### Intel Macs

There is no standalone `t3` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/pingdotgg/t3code/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/pingdotgg/t3code
cd t3code && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download from [GitHub Releases](https://github.com/pingdotgg/t3code/releases) or install via a package manager:

| Platform                | Command                                                          |
| ----------------------- | ---------------------------------------------------------------- |
| macOS                   | `brew install --cask t3-code`                                    |
| Windows                 | `winget install T3Tools.T3Code` or `scoop install extras/t3code` |
| Arch Linux              | `yay -S t3code-bin` (or `yay -S t3code-nightly-bin`)             |
| Nix (flakes, Nix 2.30+) | `nix profile add github:NixOS/nixpkgs/nixos-unstable#t3code`     |

If you haven't added the Extras bucket, run `scoop bucket add extras` before installing with Scoop.

- **Arch Linux**: update AUR packages via your AUR helper (`yay -Syu`).
- **Linux Flatpak**: F10 Code's desktop app for Linux (x86-64), from its own repository, with what the sandbox does and doesn't do: [Flatpak](./flatpak.md). F10 Code has no AppImage or desktop `.deb`.
- **NixOS / Home Manager**: Add `pkgs.t3code` to `environment.systemPackages` or `home.packages` (`t3code-desktop` launches the app; `t3` is included). Update via Nix rather than the in-app updater.

### Ubuntu

On Ubuntu 26.04 or newer, F10 Code's apt repository has the server, `f10code-server`, on x86-64 and ARM64, for a machine you reach from F10 Code's apps. It doesn't start on its own: run `f10 service install` as the user it should run as, which starts it as that user's systemd user service. It doesn't update itself, and `f10 update` only says so. To update it, run `sudo apt update && sudo apt install --only-upgrade 'f10code-*' && f10 service restart`; `sudo apt upgrade` works too, but the running server stays on the old version until `f10 service restart`. The desktop app is the [Flatpak](./flatpak.md). The repository also has the launcher [VM threads](./vm-threads.md#isolated-vms-on-ubuntu) need on Ubuntu, `f10code-vm-launcher`.

```bash
sudo install -d /usr/share/keyrings
curl -fsSL https://dl.f10code.app/apt/f10code-archive-keyring.gpg | sudo tee /usr/share/keyrings/f10code-archive-keyring.gpg >/dev/null
sudo tee /etc/apt/sources.list.d/f10code.sources >/dev/null <<'EOF'
Types: deb
URIs: https://dl.f10code.app/apt
Suites: stable
Components: main
Signed-By: /usr/share/keyrings/f10code-archive-keyring.gpg
EOF
sudo apt update && sudo apt install f10code-server
```

For the Nightly track, use `Suites: nightly`. Nightly versions sort above the Stable release they lead up to, so to go back from Nightly to Stable, switch the suite, run `sudo apt update`, then either wait for the next Stable release or downgrade with `sudo apt install --allow-downgrades f10code-server=<version>` (add `f10code-vm-launcher=<version>` if you have the VM launcher), where `apt policy f10code-server` lists the versions.

**After a downgrade the server may not start.** An older version refuses settings that a newer one wrote, because it would lose some of them. `f10 service restart` and `f10 service status` then say that `gateway.json` "was written by a newer version of F10 Code", and nothing is changed. Either install the newer version again, or start over with new remote access settings: move `~/.f10/gateway/gateway.json` to another folder, then run `f10 service restart`. Starting over gives this machine new keys, so you set up remote access again and pair every device again. Projects and threads aren't in that file. The same applies to a server installed with `install.sh`.

The repository used to have the desktop app as the `f10code` package. It gets no more updates: remove it with `sudo apt remove f10code` and install the [Flatpak](./flatpak.md).

### What the Linux server's fence changes

F10 Code's server on Linux (`f10code-server`, or the archive from `install.sh`) starts only under its gateway, `f10-gateway`, which runs it in its own user, network and mount namespaces. Remote apps reach it only through the gateway. Things to know:

- **Agents can't use some host tools.** `sudo`, `ping`, rootless `podman` and `fusermount` (sshfs, AppImages) fail inside the server. Agents also can't add systemd user units by writing them to `~/.config/systemd` or `~/.local/share/systemd/user`, which are read-only to the server.
- **Linked systemd folders show a warning.** If `~/.config`, `~/.config/systemd` or another systemd unit folder is a symbolic link (a dotfile manager's, say), the server still starts, but `f10 status` and **Settings → Sharing & access** warn (`fence_linked_dir`): the server could swap that link to add a unit. Replace it with a real folder.
- **On Ubuntu, the package lifts a restriction for every user.** Ubuntu lets unprivileged programs create user namespaces only under an AppArmor profile that allows it. `f10code-server` installs one for `/usr/lib/f10code-server/f10-gateway`, and anything that program starts inherits it. So once the package is installed, any local user can create user namespaces through it.
- **`f10 update` doesn't replace the gateway.** On a server installed with `install.sh`, it updates everything else. If the gateway is older than the release, `f10 update` and `f10 status` say so and print the commands: run the installer again (`curl -fsSL https://dl.f10code.app/install.sh | sh` installs the newest release on your track, or the one in `T3CODE_VERSION`), then `f10 service restart`. If you set `T3CODE_HOME` or `T3CODE_INSTALL_BIN_DIR` when you installed, set them again. Settings, paired devices and threads stay. After going back to an older version, or from Nightly to Stable, keep the gateway you have: a newer one works with an older server.
- **Webhooks are off until you turn them on.** The server listens only inside its fence, so the gateway takes webhook deliveries for it, at an address you set. See [Let webhooks in](./project-settings.md#let-webhooks-in).
- **Fedora: a crash can leave pasta running.** If the gateway is killed or crashes outside its systemd service, its `pasta` network helper keeps running until the gateway starts again, which stops it.
- **Old desktop installs stop updating.** AppImages and the old `f10code` desktop `.deb` get no more updates. An AppImage shows an update error on every check (`ERR_UPDATER_NO_FILES_PROVIDED`). Move to the [Flatpak](./flatpak.md).

### The `t3` command

The desktop app bundles `t3` and sets it up on first launch (manage anytime under **Settings → About → t3 command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `t3 app` (or `t3 app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). T3 Code manages its own server runtime inside WSL automatically.

## Mobile app

The F10 Code mobile app isn't published yet: there is no store listing or download for it. The T3 Code apps on the App Store and Google Play are upstream's, not F10 Code's. Once available, the mobile app connects to a server on another machine via [remote access](./remote-access.md) or [end-to-end encrypted remote access](./remote-access-encrypted.md#mobile).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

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
