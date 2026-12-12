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

- **VM threads.** Run Claude in its own Firecracker VM, with a network allowlist and pushes you approve. See [VM threads](./docs/user/vm-threads.md) for what it isolates and what it needs.
- **Its own Linux releases.** Nightly builds, and a Stable track that promotes each nightly after a week, served from [f10code.app](https://f10code.app).

Everything else comes from upstream: Claude Code, Codex, OpenCode, Grok Build, Antigravity, Kiro, Pi, Muse Code, fx, and any [ACP](./docs/user/providers-acp.md) agent; desktop and web clients; remote access; and git worktrees per thread.

## Install

F10 Code ships for Linux on x86-64 and ARM64. It installs next to T3 Code: its data lives in `~/.f10` and its command is `f10`.

### Desktop app

- **AppImage**: [F10-Code-x86_64.AppImage](https://f10code.app/releases/F10-Code-x86_64.AppImage) or [F10-Code-arm64.AppImage](https://f10code.app/releases/F10-Code-arm64.AppImage). `.deb` packages are in each release's folder under `https://f10code.app/releases/`.
- **Flatpak**: from F10 Code's own repository, not Flathub. See [F10 Code as a Flatpak](./docs/user/flatpak.md).
- **Debian 13 / Ubuntu 26.04+**: from F10 Code's apt repository (`f10code`), which `apt upgrade` keeps updated, along with the VM launcher. See [Debian and Ubuntu](./docs/user/install.md#debian-and-ubuntu).

### Server only

This installs the server and the `f10` command, with no Node or npm needed:

```bash
curl -fsSL https://f10code.app/install.sh | sh
f10 service install   # run it as a systemd user service
f10 pair              # print a pairing link for the desktop app
```

### Sign in to an agent

F10 Code needs one agent that is installed and signed in. For example, install [Claude Code](https://claude.com/product/claude-code) and run `claude auth login`, or install [Codex CLI](https://developers.openai.com/codex/cli) and run `codex login`. [Provider setup](./docs/user/install.md#providers) has the steps for each agent.

## Documentation

- [VM threads](./docs/user/vm-threads.md)
- [F10 Code as a Flatpak](./docs/user/flatpak.md)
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
