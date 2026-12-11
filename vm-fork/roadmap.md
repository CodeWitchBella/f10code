# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how.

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
- **Untested surfaces.** The packaged desktop app, and aarch64 hosts (the image pins and the agent are x86_64 only).
- **Servers sharing a T3 home replace each other's image.** Two packaged servers of different
  versions on one home (the desktop app and `npx t3`) each download `vm/images` for their own guest
  files, back and forth.
- **Claude releases are trusted over HTTPS.** A VM's Claude is checked against the checksum in
  its release's `manifest.json`, but the manifest's signature (`manifest.json.sig`) isn't verified.
  The SDK's own pin is the exception: its checksum ships with the server. A VM that boots before
  its instance's first version check after a server start runs the pin.
- **Dev servers don't check the image.** A dev server never updates `vm/images`, so it boots
  whatever is there, even an image built from older guest files than the checkout's.
- **Disks only grow.** Firecracker's virtio-blk has no discard (its PR was closed unmerged in 2026),
  so files a VM deletes keep their space until **Delete VM**. Reclaiming it must happen in the guest
  (`fstrim` once discard lands), never by parsing a disk on the host.
- **Layers are replaced by age only.** A project gets a new layer once its newest is a week old,
  however far the repository moved. A thread on a branch far from the layer's writes the difference
  to its own disk (about 135 MiB for `main` against a 9 MiB thread on the layer's branch in this
  repository).
- **A VM turn's diff includes what it pulled.** Host turns leave out files a pull or merge
  brought in (`listAuthoredPaths`); VM turns count every change in `/workspace` as the turn's own.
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
- **Keeping Claude across a server restart.** Claude already survives a hibernate in its guest
  agent session; a server stop still kills it, since restart recovery re-runs interrupted turns.
  An idle session could keep it if the host recorded the session id with the snapshot.
- **More MCP for VM threads**, each only once it can be scoped correctly: creating threads in the
  same VM or a new VM (children inherit isolation), read-only access to other threads and projects,
  forge tools through a policy, `html_preview` and `html_render`, `request_secret`, `t3_feedback`.
- **User config in the guest.** Sync user skills, `CLAUDE.md` and plugins read-only. Run user stdio
  MCP servers on the host and expose them through the proxy so their secrets stay out.
- **Clients.** The web client sending `force-worktree` so only old and mobile clients get
  remapped by **Worktree means VM**.
- **Host features for VM threads.** The file browser and search, previews and dev-server
  detection, through the same exec seam. Starting a VM thread from uncommitted local changes.
- **Hardening.** A userspace network stack over vsock if proxy-only networking proves too
  limiting (SSH remotes, raw TCP, UDP), behind the same host policy.
- **Jailer setup.** Moving VMs back to the T3 home on `vm uninstall-jailer` (today it deletes or
  keeps their disks). A jailed run on Ubuntu 26.04; it is checked on Fedora only. The setup as an
  RPM or deb package.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Images.** Project toolchains through a user setup script that runs over the base image, the
  server's only customization point (the images folder and per-file paths are gone). A published base
  image downloaded on first use; per-project images built from a Dockerfile in the repository.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
- **aarch64 hosts.** `aarch64-linux` outputs in `nix/flake.nix` (Firecracker, the jailer, and a
  guest kernel from Firecracker's aarch64 CI config), an aarch64 rootfs from CI, the guest agent
  built for aarch64, per-architecture pins in `guestImage.ts`, and an install script that accepts
  aarch64. Needs an aarch64 host with KVM to run `vm:prove` on.
