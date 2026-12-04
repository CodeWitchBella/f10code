# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how.

## Known gaps

- **Evals never ran.** The model-facing text for the VM options of `t3_thread_launch`,
  `schedule_task` and `delegate_task` changed without an eval run, and the three VM eval cases have
  only built with `--dry-run`. They need an Anthropic API key in `.env` ([evals](../evals/README.md)).
- **T3 instructions describe tools VM threads lack.** The orchestration sections of the system
  prompt still mention tools outside `VM_THREAD_TOOLS`. Trim them for VM threads once the evals can
  run, starting from a case that fails.
- **Mobile.** The app has no VM option of its own (only **Worktree means VM**), no VM state or
  **Delete VM**, offers `@` threads and projects in VM threads, and shows the host project folder in
  its Git and file views for VM threads.
- **VM launches are local only.** MCP refuses a VM request bound for a linked environment
  (`refusesLinked`), because a peer that predates VM threads would start a host worktree. Allowing
  it needs a peer capability check.
- **Node's `fetch` ignores the proxy.** The guest doesn't set `NODE_USE_ENV_PROXY=1`, so Node
  scripts that use the built-in `fetch` fail on DNS instead of going through the proxy.
- **Proxy limits.** No per-VM cap on concurrent connections or open tunnels; a hostile guest can
  hold many host sockets until its VM stops. Response bodies aren't scrubbed for credentials (the
  provider never echoes them).
- **Exec cost.** Every exec, spawn and terminal starts its own ssh client and Node proxy command
  (about 40 MB and 50 ms). An ssh ControlMaster per VM or a guest agent would cut that.
- **Untested surfaces.** The packaged desktop app (the ssh proxy command runs the server's Node with
  `ELECTRON_RUN_AS_NODE`), and aarch64 hosts (the image pins are x86_64 only).
- **"Deleted" depends on loaded runs.** The header shows **Deleted** when the open thread's loaded
  runs include one that started; a long thread whose older runs aren't loaded can read
  **Not created**.
- **Code health.** Preview and asset URL refusals live in `ws.ts` handlers because those services
  can't read threads. `VmProxy`'s provider forwarding fails with Node's `Error`. Display-only host
  reads for VM threads (the auto-compact window report, the auto-mode notice) still read the host's
  Claude settings. `packages/vm-firecracker` calls `process` directly. The git route passes the host
  environment to all of receive-pack as prefixed variables, not only to the upstream push. VM
  terminals never count as busy when a thread settles. **Delete VM** on an idle Claude session logs
  a harmless warning. Image rebuilds download the Claude binary (about 340 MB) again.

## Ideas

- **Speed.** Snapshot-based thread creation: boot a template VM once, snapshot it, restore it per
  thread; the same mechanism gives fast resume after an idle stop. Hibernation on server stop, or
  reattaching to running VMs after a restart, for VMs with no turn in flight. Auto-deleting idle VM
  disks (the transcript mirror keeps the thread readable and the next message recreates the VM).
- **Guest agent.** Replace sshd with a T3 guest binary for exec, stdio, PTYs and files over vsock,
  with E2B's `envd` as the reference design.
- **More MCP for VM threads**, each only once it can be scoped correctly: creating threads in the
  same VM or a new VM (children inherit isolation), read-only access to other threads and projects,
  forge tools through a policy, `html_preview` and `html_render`, `request_secret`, `t3_feedback`.
- **User config in the guest.** Sync user skills, `CLAUDE.md` and plugins read-only. Run user stdio
  MCP servers on the host and expose them through the proxy so their secrets stay out.
- **Clients.** A real VM option in the mobile workspace picker. The web client sending
  `force-worktree` so only old and mobile clients get remapped by **Worktree means VM**.
- **Host features for VM threads.** Checkpoints, rollback and diffs by running Git in the guest
  through the exec seam; then the file browser and search, previews and dev-server detection.
  Starting a VM thread from uncommitted local changes.
- **Hardening.** The jailer as an opt-in. A userspace network stack over vsock if proxy-only
  networking proves too limiting (SSH remotes, raw TCP, UDP), behind the same host policy.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Images.** A published base image downloaded on first use; per-project images built from a
  Dockerfile in the repository.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
