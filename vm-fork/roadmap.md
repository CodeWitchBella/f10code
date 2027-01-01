# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how. What F10 hides from T3 Code and could bring back is in [hidden.md](hidden.md).

## Next, in order

1. **Test what a VM can do through Zed.** Zed's source suggests that the machine it connects to can start
   programs on the user's own computer (a project's MCP servers run locally, and the remote side can mark a
   folder as trusted). Nobody has tried that. **Open VM in Zed** is already on in other builds, so the
   result decides whether it stays on there too.
2. **More agents in VM threads.** OpenCode is the first of the ACP Registry. Left are other agents, each with a recipe for its
   login VM and a proof of it, and model providers of the user's own in OpenCode, with the host they are at.
3. **Agents can control a VM thread's preview.** Previews are for the user only; this lets the thread's
   agent open, read and click in one.
4. **MCP apps in the Linux releases.** They don't show there today: the desktop app and paired devices
   use the encrypted connection, which doesn't carry them. Asked for on 2026-12-24.
5. **Run Git in a VM instead of on the host.** Status, diffs, checkpoints, commits, fetches and pushes
   run host Git on project folders that a VM thread's push can change, so every Git feature that runs
   a program (hooks, included config, filters, `core.fsmonitor`) has to be closed one by one. Git in a
   VM would close them together, and a project's hooks could run again for commits made in the app.
   To work out: which VM does it for projects without a running thread, speed on large repositories,
   and how to give it the user's own files, Git identity, signing keys and remote logins. Asked for on
   2026-12-22.
6. **Machine linking over WebRTC.** Linking is off until then (`MachineLinking` in
   `apps/server/src/machineLinking.ts`). Before turning it on, settle VM launches on a linked
   machine: MCP refuses them (`McpToolAccess.routed`), because a peer that predates VM threads would
   start a host worktree, and allowing them needs a peer capability check.

Left from **Ready to announce, part 2**: the `mcp-tool-use` evals for what a preview tells the agent about
download-only hosts. They need an API key.

## Later

- **Untested surfaces.** In the Flatpak on Ubuntu, a real Claude turn.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **Local devices for the sandboxed Flatpak.** The Device panel's local host (adb, emulators) is
  hidden there, since its tools aren't in the sandbox; investigate a way to reach them.
- **Open in external terminal**, on every build. No portal or URL scheme opens one, so in the
  Flatpak it would be a broker operation that takes only a path, with the terminal
  (`xdg-terminal-exec` or host config) chosen on the host. The same shape could open a path in a
  terminal editor, if those start to matter.
- **The user's stdio MCP servers in the Flatpak.** They run on the server's side, not in the guest
  (`ClaudeVm.ts`), and their commands (`npx`, `uvx`, `docker`, …) aren't in the sandbox, so they
  don't start there. Likely fixable by running them in the sandbox.
- **EPUB over an encrypted connection without serving HTML or scripts over the channel.** Mobile
  opens EPUBs on RTC routes by serving the web reader page, a sandbox shim and flat `/assets/*`
  build files through a render grant. Investigate a reader bundled in the app, so only the book
  crosses the channel.

## To look at later

Candidates not yet decided on: each needs a yes before it moves to a section above, or a no to drop
it. These came from the v0.1.16 rebase's isolation review and checks (2026-12-12).

- **Choose how long a guest link lasts.** Fixed at 24 hours. Asked for on 2026-12-28.
- **Say that a device's clock is wrong.** An encrypted connection fails when the device's clock is hours
  off, and nothing tells the user why. Found 2026-12-29.
- **HTML visuals for guests.** The guest page shows a line of text instead; [hidden.md](hidden.md) says what
  it takes.
- **A smaller guest page.** It loads 6.25 MB of scripts, since the timeline it shares with the app pulls in the
  app's connection code.
- **Smaller host reads.** The skill scan's cwd and the turn-start reservation lock key use the host
  project root for VM threads; they read and lock only.
- **Agent HTML can't `fetch()` its own files**, over direct HTTP or an encrypted connection (tags
  such as script, link and img work). Allow it once a safe CORS path exists, e.g. the server sending
  `Access-Control-Allow-Origin: null` on HTML-grant assets, for direct HTTP and `f10render` alike.
- **Device-hub WebRTC streams over an encrypted connection.** Hosts that stream only over WebRTC
  show the "not available over this connection" label, since their media needs a network path to
  the host. Carrying the hub's WebRTC signaling over the encrypted channel would lift it; it needs
  its own security review first.

- **Open VM in Zed in the Flatpak and the `.deb`.** Off there: the gateway's fence needs a port in the
  gateway for it. Wait for the result of the Zed test under Next.

- **Named access presets** for VM threads, like the environments in Claude Code's cloud, on top of
  project defaults and per-thread changes.

- **Try a message again when its VM has just died.** Sent within a moment of the VM's end, it still takes that VM
  for a running one and fails with "The VM's guest agent could not be reached". The next message works. Seen once, in a
  proof on a busy computer (2027-01-01).
- **Give a running VM more memory.** A new **Memory** setting counts only from the VM's next start.
  Firecracker's `/hotplug/memory` grew a test VM from 1 to 33 GiB with today's guest kernel, in seconds
  (2027-01-01). To find out first: hibernation and restore, and arm64. The most it can grow to is set at
  boot, and shrinking is slow.
- **Grow the login VM as it fills up,** to use less memory while idle. Its limit is the computer's whole
  memory, and the guest's bookkeeping for that takes about 1.6% of it: 1.3 GB at 64 GiB, against 0.6 GB for a VM that
  grew to 33 GiB and 0.1 GB for one still at 1 GiB. Something has to grow it in time, or a thread that suddenly needs a lot runs out.
- **Several models on a new thread.** One VM for each, as T3 Code makes a worktree for each. Asked for on 2027-01-01.
- **Move a VM thread to another project.** The conversation continues in a new VM of that project. To settle: what
  happens to the old VM and its unpushed work. Asked for on 2027-01-01.
- **No agent on the host at all.** Claude and Codex still write commit messages, pull request texts and dictation cleanup there, and
  do their sign-in, status, model and limit checks. Move it all to login VMs, Claude's included. Asked for on 2027-01-01.
- **OpenCode's own subagents, commands, goals and memory.** They can start programs beside the sign-in in the login VM, so its
  programs have to run in the thread's VM first. Asked for on 2027-01-02.

## Speed, last

- **Snapshot-based thread creation.** Boot a template VM once, snapshot it, restore it per thread.
- **Auto-deleting idle VM disks.** The transcript mirror keeps the thread readable and the next
  message recreates the VM.
- **Surviving a server restart.** Reattach to running VMs with no turn in flight. Claude already
  survives a hibernate in its guest agent session; a server stop still kills it, since restart
  recovery re-runs interrupted turns. An idle session could keep it if the host recorded the session
  id with the snapshot.
- **Project layers.** A project gets a new layer once its newest is a week old, however far the
  repository moved, so a thread on a branch far from the layer's writes the difference to its own
  disk (about 135 MiB for `main` against a 9 MiB thread on the layer's branch in this repository).
