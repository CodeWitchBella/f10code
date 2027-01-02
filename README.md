<p align="center">
  <a href="https://f10code.app">
    <img src="./assets/f10/web-icon-192x192.png" width="80" height="80" alt="F10 Code logo" />
  </a>
</p>

<h1 align="center">F10 Code</h1>

<p align="center">An unofficial fork of T3 Code that can run coding agents in VMs.</p>

<p align="center">
  <a href="https://f10code.app"><strong>Download</strong></a> ·
  <a href="./docs/user/vm-threads.md">VM threads</a> ·
  <a href="./docs/README.md">Docs</a>
</p>

F10 Code is a fork of [T3 Code](https://github.com/pingdotgg/t3code), the open-source control plane for coding agents. It runs the agents on your machine and gives them one fast interface. **It is not affiliated with or endorsed by T3 Tools, Inc.**

What the fork adds:

- **VM threads.** Run Claude, Codex or OpenCode in its own Firecracker VM, with a network allowlist and pushes only to the project's own remote. See [VM threads](./docs/user/vm-threads.md) for what it isolates and what it needs.
- **Encrypted remote access without a VPN.** Reach your computer from the desktop, web or Android app over a direct, end-to-end encrypted WebRTC connection. Your traffic never passes through a relay. It's experimental, and some networks, mobile ones especially, block direct connections. See [End-to-end encrypted remote access](./docs/user/remote-access-encrypted.md) for what it needs. [See how it works](https://f10code.app/remote).
- **Its own Linux releases.** Nightly builds, and a Stable track that promotes each nightly after a week, served from [f10code.app](https://f10code.app).

Agents run only in VMs, and only Claude, Codex and OpenCode run there; upstream's other agents are listed as unavailable. Everything else comes from upstream: desktop, web and mobile clients, and source control.

## Install

F10 Code ships for Linux: the desktop app and the server, on x86-64 and ARM64. It installs next to T3 Code: its data lives in `~/.f10` and its command is `f10`.

### Desktop app

The desktop app is a Flatpak, from F10 Code's own repository, not Flathub. See [F10 Code as a Flatpak](./docs/user/flatpak.md). There is no AppImage or desktop `.deb` any more.

### Server only

On Fedora, this installs the server and the `f10` command, with no Node or npm needed:

```bash
sudo dnf install git passt squashfs-tools acl
curl -fsSL https://dl.f10code.app/install.sh | sh
f10 service install   # run it as a systemd user service
f10 pair              # print a pairing link and its code for the desktop app
```

On Ubuntu 26.04+, install the apt repository's `f10code-server` package instead of the first two commands: the server starts there only with it. `apt upgrade` updates it. See [Ubuntu](./docs/user/install.md#ubuntu). F10 Code supports the latest Fedora and Ubuntu 26.04+ on Linux.

### Sign in to an agent

F10 Code runs Claude, Codex and OpenCode. For Claude or Codex, install it and sign in: [Claude Code](https://claude.com/product/claude-code) (`claude auth login`) or [Codex](https://developers.openai.com/codex/cli) (`codex login`). Or add [OpenCode](./docs/user/providers-opencode.md) in the app, with GitHub Copilot, ChatGPT or an API key; it needs no installation. See [Provider setup](./docs/user/install.md#providers).

## Documentation

- [VM threads](./docs/user/vm-threads.md)
- [F10 Code as a Flatpak](./docs/user/flatpak.md)
- [End-to-end encrypted remote access](./docs/user/remote-access-encrypted.md)
- [Remote access from another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [FAQ](./docs/user/faq.md)

[All docs](./docs/README.md) has the full list. Most of them are upstream's and still say T3 Code and `t3`.

## Contributing

Don't report F10 Code problems upstream. A bug that also happens in T3 Code belongs [upstream](https://github.com/pingdotgg/t3code).

Build from source with the [development runbook](./docs/operations/00_development.md#first-checkout). The [architecture overview](./docs/internals/01_architecture.md) explains how it works.

## License and trademarks

The source code is licensed under the [MIT License](./LICENSE), as upstream's is.

The MIT license covers only the source code. **T3 Code** and its name, wordmark, logos, and icons are trademarks of T3 Tools, Inc. F10 Code uses its own name and icons and is not an official version of T3 Code. See [TRADEMARK.md](./TRADEMARK.md).
