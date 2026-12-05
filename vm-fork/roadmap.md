# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how.

## Next: hibernate idle VMs

Snapshot an idle VM's memory instead of stopping it, so a database or dev server the agent started
is still there next turn, and idle VMs give back their RAM much sooner than the 10-minute idle stop.
A Firecracker or image upgrade still loses that state through a cold boot, which beats losing it
every 10 minutes.

- **The idle stop is what kills an agent's services today.** Claude Code runs each Bash call in its
  own session, so the `pkill --session` that stops Claude on session release never reaches them:
  `&`, `nohup` and `setsid` processes all survived it in a test. (On the host, the release killed
  all three.)
- **Hibernate only when nothing would break.** A restore resets vsock, which drops ssh sessions
  (commands, terminals, the Claude process) and guest-to-host connections through the proxy socket.
  Connections inside the guest survive. Both kinds cross a socket the server owns: ssh sessions hold
  runtime leases, and `VmProxy` already counts each VM's connections. Pause the VM, then check both
  (a paused guest opens nothing new); if either is in use, resume and retry later. An open terminal
  or a live Claude session keeps the VM running, as it does today.
- **Measured** on one VM (4 GiB RAM, about 260 MiB used): pause 7 ms; full snapshot 2.6–3.4 s;
  restore until sshd answers 36 ms and first exec 87 ms, against a 303–406 ms cold boot. Background
  processes, in-guest connections and the page cache survived. A connection held to the host closed
  at restore, and a command running over ssh during the snapshot lived on without its connection.
  The first reply to a message takes 2.0 s from an idle-stopped VM and 1.4 s from a running VM whose
  Claude session was released (Claude starting in the guest about 0.4 s, the model about 0.8 s). A
  hibernated VM always has a released session, so a restore should land near 1.5 s (not measured end
  to end). In the runtime (4 GiB guest, snapshot on tmpfs): a hibernate took 3.0 s (guest `sync`
  0.1 s, snapshot 2.75 s), and a restore until sshd answered 58 ms. Getting to the warm 0.95 s would need the Claude process to survive hibernation, which
  needs stdio that can be reattached after a restore, not ssh.
- **Open before it ships:**
  - **Snapshot size.** A full snapshot writes all of the guest's RAM (4096 MiB on disk for 260 MiB
    used), and each hibernated VM keeps the file. Diff snapshots with dirty-page tracking are
    untested; punching holes over zero pages afterwards took 1.5 s and left 267 MiB.
  - **Guest clock.** It stops while hibernated (25 s behind after 20 s). Nothing in the guest
    resyncs it, and the agent user can't set it.
  - **Invalidation.** A snapshot only fits the Firecracker binary, image and VM config it was taken
    with. Record them with it and cold-boot on any change; **Delete VM** removes it.
  - **State.** `VmRuntime.state` derives a hibernated status from the snapshot files, like the
    others.
  - **Claude background tasks.** A `run_in_background` task pins the Claude session for up to 4
    silent hours, which keeps its VM running under the connection rule. Whether VM threads should
    cap that is open.
  - **Server stop.** Hibernated VMs outlive a restart as files. Hibernating running idle VMs at stop
    would cost a snapshot each, which [design.md](design.md) rejects for slowing shutdown.
  - When it ships, rewrite the hibernation bullet in [design.md](design.md).

## Known gaps

- **Evals never ran.** The model-facing text for the VM options of `t3_thread_launch`,
  `schedule_task` and `delegate_task` changed without an eval run; the three VM eval cases have only
  built with `--dry-run`. We chose to watch real use instead. Run them ([evals](../evals/README.md))
  when an agent misses the VM option or asks for a VM unprompted.
- **T3 instructions describe tools VM threads lack.** The orchestration sections of the system
  prompt still mention tools outside `VM_THREAD_TOOLS`. Trim them for VM threads when real use shows
  an agent reaching for a missing tool, starting from an eval case that reproduces it.
- **VM launches are local only.** MCP refuses a VM request bound for a linked environment
  (`McpToolAccess.routed`), because a peer that predates VM threads would start a host worktree. Allowing
  it needs a peer capability check.
- **Proxy responses aren't scrubbed.** Response bodies aren't checked for credentials (the
  provider never echoes them).
- **Exec cost.** Every exec, spawn and terminal starts its own ssh client and Node proxy command
  (about 40 MB and 50 ms). An ssh ControlMaster per VM or a guest agent would cut that.
- **Untested surfaces.** The packaged desktop app (the ssh proxy command runs the server's Node with
  `ELECTRON_RUN_AS_NODE`, and the image updater needs Podman on its `PATH`), and aarch64 hosts
  (the image pins are x86_64 only).
- **Servers sharing a T3 home rebuild each other's image.** Two packaged servers of different
  versions on one home (the desktop app and `npx t3`) each rebuild `vm/images` from their own guest
  files, back and forth.
- **Claude releases are trusted over HTTPS.** A VM's Claude is checked against the checksum in
  its release's `manifest.json`, but the manifest's signature (`manifest.json.sig`) isn't verified.
  The SDK's own pin is the exception: its checksum ships with the server. A VM that boots before
  its instance's first version check after a server start runs the pin.
- **Images the server doesn't manage aren't checked.** VM starts wait for the server's own image,
  but an images folder the user set, or a dev server's, boots whatever is there, even with a
  `t3-init` older than the server's. When a change breaks that contract (as layers did), record a
  contract version in the image's inputs and refuse older images.
- **Disks only grow.** Firecracker's virtio-blk has no discard (its PR was closed unmerged in 2026),
  so files a VM deletes keep their space until **Delete VM**. Reclaiming it must happen in the guest
  (`fstrim` once discard lands), never by parsing a disk on the host.
- **Layers are replaced by age only.** A project gets a new layer once its newest is a week old,
  however far the repository moved. A thread on a branch far from the layer's writes the difference
  to its own disk (about 135 MiB for `main` against a 9 MiB thread on the layer's branch in this
  repository).
- **"Deleted" depends on loaded runs.** The header shows **Deleted** when the open thread's loaded
  runs include one that started; a long thread whose older runs aren't loaded can read
  **Not created**.
- **Code health.** Preview and asset URL refusals live in `ws.ts` handlers because those services
  can't read threads. `VmProxy`'s provider forwarding fails with Node's `Error`. Display-only host
  reads for VM threads (the auto-compact window report, the auto-mode notice) still read the host's
  Claude settings. `packages/vm-firecracker` calls `process` directly. The git route passes the host
  environment to all of receive-pack as prefixed variables, not only to the upstream push. VM
  terminals never count as busy when a thread settles. **Delete VM** on an idle Claude session logs
  a harmless warning.

## Ideas

- **Speed.** Snapshot-based thread creation: boot a template VM once, snapshot it, restore it per
  thread. Reattaching to running VMs after a restart, for VMs with no turn in flight. Auto-deleting
  idle VM disks (the transcript mirror keeps the thread readable and the next message recreates the
  VM).
- **Dependency layers.** A second shared read-only layer per project for installed dependencies
  (`node_modules` and the like), keyed by the lockfile, so threads don't each install them.
- **Guest agent.** Replace sshd with a T3 guest binary for exec, stdio, PTYs and files over vsock,
  with E2B's `envd` as the reference design.
- **More MCP for VM threads**, each only once it can be scoped correctly: creating threads in the
  same VM or a new VM (children inherit isolation), read-only access to other threads and projects,
  forge tools through a policy, `html_preview` and `html_render`, `request_secret`, `t3_feedback`.
- **User config in the guest.** Sync user skills, `CLAUDE.md` and plugins read-only. Run user stdio
  MCP servers on the host and expose them through the proxy so their secrets stay out.
- **Clients.** The web client sending `force-worktree` so only old and mobile clients get
  remapped by **Worktree means VM**.
- **Host features for VM threads.** Checkpoints, rollback and diffs by running Git in the guest
  through the exec seam; then the file browser and search, previews and dev-server detection.
  Starting a VM thread from uncommitted local changes.
- **Hardening.** The jailer as an opt-in. A userspace network stack over vsock if proxy-only
  networking proves too limiting (SSH remotes, raw TCP, UDP), behind the same host policy.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Images.** A first build started from the app (the server already keeps an image current, but
  a packaged install still needs a checkout for the first `vp run vm:image`). A published base
  image downloaded on first use; per-project images built from a Dockerfile in the repository.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
