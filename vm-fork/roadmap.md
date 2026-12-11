# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how.

## Next, in order

1. **Code health.**
   - Preview and asset URL refusals live in `ws.ts` handlers because those services can't read
     threads.
   - Display-only host reads for VM threads (the auto-compact window report, the auto-mode notice)
     still read the host's Claude settings.
   - `packages/vm-firecracker` calls `process` directly.
   - The git route passes the host environment to all of receive-pack as prefixed variables, not
     only to the upstream push.
   - VM terminals never count as busy when a thread settles.
2. **Project setup scripts.** Project toolchains through setup that runs over the base image, the
   server's only customization point (the images folder and per-file paths are gone). Two sources,
   in order: a script committed in the repository, then setup instructions from the project's
   settings. Both run in a VM when the project layer is built, so threads share the result; a changed
   script or setting means a new layer.
3. **Flatpak.** Publish F10 Code as a Flatpak next to the AppImage, self-hosted: CI publishes a
   `.flatpak` bundle and a flatpak repository (`.flatpakrepo`) to the f10code R2 bucket, not
   Flathub. The sandbox must still reach `/dev/kvm` and start VMs as systemd user units on the host.
4. **Claude releases are trusted over HTTPS.** A VM's Claude is checked against the checksum in
   its release's `manifest.json`, but the manifest's signature (`manifest.json.sig`) isn't verified.
   The SDK's own pin is the exception: its checksum ships with the server. A VM that boots before
   its instance's first version check after a server start runs the pin. A release whose signature
   doesn't verify must block the VM start, not fall back.
5. **One image folder for every server.** Servers on one T3 home share `vm/images`. Two packaged
   servers of different versions (the desktop app and `npx t3`) each download their own guest files
   into it, back and forth, and a dev server never updates it, so it boots whatever is there, even an
   image built from older guest files than the checkout's. Keying the folder by the image's inputs
   hash, as CI's rootfs manifest already is, would fix both. A folder unused for 14 days and held by
   no VM is deleted, but the two most recently used always stay.
6. **User config in the guest.** Sync user skills, `CLAUDE.md` and plugins read-only, on by default
   with a switch in VM settings. `settings.json` stays out: it holds hooks, permissions and env
   values.
7. **User MCP servers.** Run user stdio MCP servers on the host and expose them through the proxy so
   their secrets stay out of the guest. Each server is opt-in for VM threads, off by default, since
   it is a way out of the VM.
8. **File browser and search** for VM threads, through the exec seam.
9. **More MCP for VM threads**, each only once it can be scoped correctly: creating threads in the
   same VM or a new VM (children inherit isolation), read-only access to other threads and projects,
   forge tools through a policy, `html_preview` and `html_render`, `request_secret`, `t3_feedback`.

## Later

- **VM launches are local only.** MCP refuses a VM request bound for a linked environment
  (`McpToolAccess.routed`), because a peer that predates VM threads would start a host worktree.
  Allowing it needs a peer capability check.
- **Untested surfaces.** The packaged desktop app. A jailed run on Ubuntu 26.04; the jailer is checked
  on Fedora only.
- **A VM turn's diff includes what it pulled.** Host turns leave out files a pull or merge
  brought in (`listAuthoredPaths`); VM turns count every change in `/workspace` as the turn's own.
- **Previews and dev-server detection** for VM threads, through the exec seam.
- **Starting a VM thread from uncommitted local changes.** **VM on current checkout** covers
  committed work only.
- **Jailer setup.** Moving VMs back to the T3 home on `vm uninstall-jailer` (today it deletes or
  keeps their disks). The setup as an RPM or deb package.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
- **aarch64 hosts.** `aarch64-linux` outputs in `nix/flake.nix` (Firecracker, the jailer, and a
  guest kernel from Firecracker's aarch64 CI config), an aarch64 rootfs from CI, the guest agent
  built for aarch64, per-architecture pins in `guestImage.ts`, and an install script that accepts
  aarch64. Needs an aarch64 host with KVM to run `vm:prove` on. Untested so far: the image pins and
  the agent are x86_64 only.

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
  A second shared read-only layer for installed dependencies (`node_modules` and the like), keyed by
  the lockfile, would spare threads installing them.

## Blocked upstream

- **Disks only grow.** Firecracker's virtio-blk has no discard (its PR was closed unmerged in 2026),
  so files a VM deletes keep their space until **Delete VM**. Reclaiming it must happen in the guest
  (`fstrim` once discard lands), never by parsing a disk on the host.
