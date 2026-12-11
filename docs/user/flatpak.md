# F10 Code as a Flatpak

F10 Code's Linux desktop app also comes as a Flatpak, from F10 Code's own repository at f10code.app, not Flathub. It's the same app as the AppImage, on x86-64 and ARM64, with Stable and Nightly as the repository's `stable` and `nightly` branches.

## Install

F10 Code's Flatpak runs on the Electron runtime from Flathub, so add Flathub first if you don't have it, then F10 Code's repository:

```bash
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak remote-add --user --if-not-exists f10code https://f10code.app/flatpak/f10code.flatpakrepo
flatpak install --user f10code app.f10code.F10Code//stable
```

This installs for your user. To install for everyone on the computer, leave out `--user` in all three commands, which asks for an administrator password; the app works the same either way.

For Nightly, install `app.f10code.F10Code//nightly`. With both installed, `flatpak make-current --user app.f10code.F10Code nightly` picks the one your app launcher opens. Updates come with `flatpak update`, not from the app.

Each release also has a single-file bundle, `F10-Code-<version>-<x86_64|aarch64>.flatpak` in its folder under `https://f10code.app/releases/`, and the newest at `https://f10code.app/releases/F10-Code-x86_64.flatpak` (`F10-Code-Nightly-x86_64.flatpak` for Nightly). `flatpak install --user ./F10-Code-x86_64.flatpak` installs it and adds the repository, so it updates like the install above.

## What the sandbox does

Almost nothing. F10 Code's server runs coding agents, git, terminals and VMs on your computer, so the Flatpak starts its server outside the sandbox, on the host, as your user, through Flatpak's `org.freedesktop.Flatpak` service. The app window stays in the sandbox, but it can read and write every file you can (`--filesystem=host`), and it can start any program on the host. Treat the Flatpak like the AppImage: it protects you from nothing the AppImage doesn't. What protects you from an agent is [VM threads](./vm-threads.md).

Because the server runs on the host, agents, provider CLIs, `git` and terminals are the ones installed on your computer, and the server reads your login shell's `PATH` as the AppImage's does. Your data is in `~/.f10`, shared with an AppImage or `f10` server on the same account; the window's own settings (size, zoom, signed-in web pages) are in `~/.var/app/app.f10code.F10Code`.

The `f10` command the app sets up runs the Flatpak's server directly, through the installation's current version, so it keeps working after an update. The app itself doesn't: after `flatpak update` (or an update from your software center) while F10 Code is open, some things can fail until you quit F10 Code and open it again, and if its server has to start again before that, the app asks you to.

## VM threads

VM threads work as they do with the AppImage: they need KVM, a systemd user manager and the other [requirements](./vm-threads.md), all on the host. The Flatpak needs no extra permission for them.

If you take the Flatpak's access to `org.freedesktop.Flatpak` away (with Flatseal, or `flatpak override --no-talk-name=org.freedesktop.Flatpak`), F10 Code still starts, but its server runs inside the sandbox, where it can't run your agents, git or VMs as it should. **Settings → Worktrees → VM isolation** then says VM threads are unavailable and shows the command that gives the access back:

```bash
flatpak override --user --talk-name=org.freedesktop.Flatpak app.f10code.F10Code
```

Restart F10 Code afterwards.
