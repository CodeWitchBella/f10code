# VM fork

This repository is a fork of [T3 Code](https://github.com/pingdotgg/t3code) that adds VM threads: a thread whose agent runs in a Firecracker microVM with no network card, behind a deny-by-default proxy, with none of the user's files or credentials. It stays a fork; nothing here is meant for upstream. The work lives on the `vm-threads` branch, rebased onto upstream's latest release.

The fork changes the server, web and desktop, never the mobile app. The unchanged app keeps working with a VM-enabled server (it decodes VM threads, and **Worktree means VM** turns its new worktrees into VMs), but it has no VM controls and shows the host project folder in its Git and file views for VM threads. Leave mobile gaps out of the roadmap.

VM threads let an agent work on input you don't trust (issues from strangers, new dependencies, web content). They defend against accidental damage and against a malicious or prompt-injected agent, including one trying to send data out.

## Where things are

- [User guide](../docs/user/vm-threads.md): what VM threads isolate and what they don't, setup, and use.
- [Internals](../docs/internals/18_vm-threads.md): the invariants VM code must keep. Read it before changing anything VM threads touch.
- [design.md](design.md): the alternatives v1 rejected, and why.
- [roadmap.md](roadmap.md): known gaps and ideas.
- [hibernation.md](hibernation.md): hibernating idle VMs: what's built, why, and what's left.

## Keeping the fork healthy

- `vp run vm:image` builds the guest image. `vp run vm:prove` proves isolation from inside a real VM thread (KVM host, one cheap Claude turn); run it after any change to VM code.
- To take upstream changes, run the [`rebase-vm-threads`](../.agents/skills/rebase-vm-threads/SKILL.md) skill. It rebases in a worktree, has a subagent review isolation against the internals doc, runs `vm:prove`, and asks before force-pushing the fork.
