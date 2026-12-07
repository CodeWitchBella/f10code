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
- **Proxy responses aren't scrubbed.** Response bodies aren't checked for credentials. The
  provider never echoes them, but a host with a network credential that echoes request headers
  shows it to the guest.
- **Untested surfaces.** The packaged desktop app (the image updater needs Podman on its `PATH`,
  and the bundle carries the guest agent only when built on Linux with the musl Rust target), and
  aarch64 hosts (the image pins and the agent are x86_64 only).
- **Servers sharing a T3 home rebuild each other's image.** Two packaged servers of different
  versions on one home (the desktop app and `npx t3`) each rebuild `vm/images` from their own guest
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
- **Archiving deletes the VM.** Archiving a VM thread keeps its disk until the thread or its VM is
  deleted. Archiving could delete it instead (the transcript mirror keeps the thread readable, and
  the next message recreates the VM from the branch), once the archive action warns about
  uncommitted or unpushed work in the VM.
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
- **Host features for VM threads.** Checkpoints, rollback and diffs by running Git in the guest
  through the exec seam; then the file browser and search, previews and dev-server detection.
  Starting a VM thread from uncommitted local changes.
- **Hardening.** The jailer as an opt-in. A userspace network stack over vsock if proxy-only
  networking proves too limiting (SSH remotes, raw TCP, UDP), behind the same host policy.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Images.** Project toolchains through a user setup script that runs over the base image, the
  server's only customization point (the images folder and per-file paths are gone). A first build started from the app (the server already keeps an image current, but
  a packaged install still needs a checkout for the first `vp run vm:image`). A published base
  image downloaded on first use; per-project images built from a Dockerfile in the repository.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
