# VM fork

This repository is a fork of [T3 Code](https://github.com/pingdotgg/t3code) that adds VM threads: a thread whose agent runs in a Firecracker microVM with no network card, behind a deny-by-default proxy, with none of the user's files or credentials. It stays a fork; nothing here is meant for upstream. The work lives on the `main` branch, rebased onto upstream's latest release.

The fork changes the server, web, desktop and the Android app; it has no iOS app. The Android app connects over [encrypted connections](../docs/user/remote-access-encrypted.md#mobile) and updates itself. It can set what a VM may access, answer its requests and open its servers, but it doesn't show the VM's state, and it can't stop or delete a VM.

VM threads let an agent work on input you don't trust (issues from strangers, new dependencies, web content). They defend against accidental damage and against a malicious or prompt-injected agent, including one trying to send data out.

## Distribution as F10 Code

Builds ship as F10 Code from f10code.app. Upstream's trademark policy requires a fork to carry its own name and icons, and running beside an upstream install requires its own identity, so the two never share a home, app id, link scheme or desktop entry. [`packages/shared/src/distribution.ts`](../packages/shared/src/distribution.ts) holds that identity; internal names (packages, `T3CODE_*` variables) stay upstream's to keep rebases small. The command is `f10`, where upstream's is `t3`.

- **UI text is renamed when it is built, not in source.** GT keys every translation by a hash of upstream's English, so editing the strings would orphan every catalog. The web build swaps the name after the GT compiler has hashed the messages ([`product-name-plugin.ts`](../scripts/lib/product-name-plugin.ts)); the desktop app swaps it in `m()`. Dev servers still say T3 Code.
- **Home is `~/.f10`**, except in the Flatpak, which keeps its data in its own folder (`~/.var/app/app.f10code.F10Code/data/f10`). The desktop app's first start offers to move or copy `~/.t3`. Worktrees and No project folders stay in `~/.t3` because threads store their absolute paths; a move adds the old worktrees folder to `previousWorktreesDirectories` so cleanup still covers it.
- **Updates come from a plain feed.** Builds bake `https://dl.f10code.app/releases` into the app in place of a GitHub repository; `T3CODE_DESKTOP_UPDATE_URL` points a build elsewhere. Stable and Nightly both read it. The Flatpak only learns of a new version there, and installs it from its own repository.
- **Releases come from CI.** Every night with changes, GitHub Actions builds the Linux server for x64 and arm64 (the archive with its `f10-gateway`, and the `.deb` `f10code-server`) and the desktop app's [Flatpak](../docs/user/flatpak.md) (the `.deb` and the Flatpak come from dl.f10code.app's own signed [apt](../docs/user/install.md#ubuntu) and Flatpak repositories), proves VM isolation on the x64 one, and Codex's and OpenCode's in runs from source, and publishes a nightly; the same files become Stable a week later. See the [release runbook](../docs/operations/06_f10-release.md).
- **No analytics** unless `T3CODE_TELEMETRY_HOST` is set where the server runs.

## Where things are

- [User guide](../docs/user/vm-threads.md): what VM threads isolate and what they don't, setup, and use.
- [Internals](../docs/internals/18_vm-threads.md): the invariants VM code must keep. Read it before changing anything VM threads touch.
- [design.md](design.md): the alternatives v1 rejected, and why.
- [roadmap.md](roadmap.md): known gaps and ideas.
- [hidden.md](hidden.md): what F10 leaves out of T3 Code for VM threads, and what bringing it back takes.
- [hibernation.md](hibernation.md): hibernating idle VMs: what's built, why, and what's left.

## Keeping the fork healthy

- `vp run vm:image` builds the guest image. `vp run vm:prove` proves isolation from inside a real VM thread (KVM host, one cheap Claude turn); run it after any change to VM code. No nightly goes out unless it passed on the x64 server archive, with a scripted Claude, and `vp run vm:prove:codex` and `vp run vm:prove:acp` from source, with scripted vendors: [when it blocks one](../docs/operations/06_f10-release.md#when-vmprove-blocks-a-nightly).
- Fork-only database schema goes in its own migration ledger and only adds `f10_` tables; see [Fork schema](../docs/internals/01_architecture.md#fork-schema).
- To take upstream changes, run the [`rebase`](../.agents/skills/rebase/SKILL.md) skill. It rebases in a worktree, has a subagent review isolation against the internals doc, runs `vm:prove`, and asks before force-pushing the fork.
