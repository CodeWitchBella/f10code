# Hibernating idle VMs

An idle VM thread is saved instead of stopped: the runtime snapshots its memory, and the next
start restores it, so a database or dev server the agent left running is still there. An MVP is on
the `vm-hibernate` branch, not yet in `vm-threads`. [roadmap.md](roadmap.md) has the measurements
and why. This file is what's left; remove an item when it ships.

## What the MVP does

- At the idle timeout the runtime syncs the guest's disks and pauses it. A VM with an ssh session
  (a runtime lease) or a guest connection through the proxy socket keeps running, since a restore
  drops both. Otherwise the runtime writes a full snapshot to `<thread>/hibernation/` and kills
  Firecracker.
- The next start loads the snapshot paused, deletes it, then resumes the guest. A snapshot is used
  once and never outlives a cold boot; either would corrupt the guest's file system. A failed
  restore cold-boots.
- A request that arrives during a hibernate waits for it; the VM then resumes and the snapshot is
  dropped. Force stop drops a snapshot too.

## Before it ships

- **Invalidation.** A snapshot only fits the Firecracker binary, kernel, rootfs, Claude drive and
  VM size it was taken with, but a restore reopens those files by path. Packaged servers rebuild
  the default image on their own ([`VmImageUpdater`](../apps/server/src/vm/VmImageUpdater.ts)), so
  a restore can run a guest over a rootfs that changed under its page cache without anyone touching
  the image. A Claude update leaves the restored VM on the old version, and a memory or vCPU change
  waits for a cold boot. Record the inputs next to the snapshot, like the image's `.inputs` files,
  and cold-boot on any difference. A Claude drive the server removed should already fail the
  restore into a cold boot (untested).
- **Free space.** A snapshot writes the VM's whole memory size into the T3 home, which usually
  shares a disk with T3 Code's own database. Filling that disk fails the snapshot, which falls back
  to the old stop, but it also fails the database's writes while it lasts. Check for the memory
  size plus a margin before writing, and stop the VM the old way when it isn't there.
- **Expiry.** A hibernated VM keeps its snapshot until its next start; only **Delete VM** and Force
  stop remove it. Ten idle VM threads at the default size hold about 40 GiB. Drop snapshots after
  an age limit; the VM then cold-boots, as it did before hibernation.
- **Guest clock.** It stops while hibernated: a process started before a 6.5-minute hibernate
  showed 3:05 elapsed after it. After a weekend hibernated the guest is two days behind, so commits
  the agent makes carry old dates and certificate checks in the guest use the wrong time. Nothing
  in the guest resyncs it, and the agent user can't set it. The host needs a way to set the guest's
  time after a restore that opens no new route out of the guest, such as a root-only command over
  the existing ssh, or the guest agent idea.
- **State and UI.** `VmRuntime.state` should derive a hibernated status from
  `<thread>/hibernation/`, like the others; the thread header says **Stopped** today. Clients
  decode `VmState.status` as a closed list ([`contracts/src/vm.ts`](../packages/contracts/src/vm.ts)),
  so a client older than the server would fail on a new member; an optional field on `stopped`
  wouldn't. New copy needs translations.
- **Snapshot size.** A full snapshot writes all of the guest's RAM (4 GiB by default, for about
  260 MiB used) on every hibernate. A restored VM also keeps the unlinked file's blocks until it
  stops, so its next hibernate briefly needs twice the space. Try diff snapshots with dirty-page
  tracking; punching holes over zero pages took 1.5 s and left 267 MiB.
- **Measure on a real disk.** The 2.5–2.75 s snapshot was written to tmpfs. Measure it on the T3
  home's disk. Also measure the first reply after a restore against an idle-stopped VM and a
  running one; the roadmap expects about 1.5 s.
- **Docs.** Add the snapshot rule (used once, deleted before the guest runs, never alongside a
  cold boot) and the connection rule to [18_vm-threads.md](../docs/internals/18_vm-threads.md),
  since code that touches the data disk or vsock must keep them. Rewrite the bullet in
  [design.md](design.md) that rejects hibernating across restarts: hibernated VMs now survive a
  restart as files and restore on their next start.

## Open questions

- **Claude background tasks.** A `run_in_background` task pins the Claude session for up to 4
  silent hours, and the session holds a lease, so its VM never hibernates. Decide whether VM
  threads cap it.
- **Server stop.** Running idle VMs still stop with the server and lose what they ran.
  Hibernating them at stop costs a snapshot each, which [design.md](design.md) rejects for slowing
  shutdown; a time budget, or hibernating only VMs already idle, could change that.
- **Connections that never close.** A guest process holding a keep-alive connection through the
  proxy (an HTTP client pool, a dev server polling an allowlisted host) keeps its VM running for
  good. The runtime logs "Kept an idle VM running" at each idle timeout; watch for it in real use
  before adding policy.

## Smaller follow-ups

- **A slow failed restore.** A restored guest whose sshd doesn't answer waits out the 30 s boot
  timeout before the cold boot. sshd answered within 60 ms in every restore so far, so restores
  could use a much shorter timeout.
- **Connections in flight at the pause.** Pausing stops the vCPUs, not Firecracker's device
  thread, so a guest connection already queued could reach the proxy socket after the check. The
  check after the snapshot catches one that lands during it; one landing later is reset by the
  restore and fails one request in the guest. Untested.
- **Many VMs at once.** VMs that go idle together each write their whole memory size at the same
  time, and nothing spaces those writes out. Smaller snapshots shrink this too.
- **Servers sharing a T3 home.** A snapshot names the vsock path of the server that took it,
  which comes from its state directory. Another server's restore of it should fail and cold-boot,
  losing what ran but not the disk. Untested.
- **Coverage.** The runtime's hibernate test needs KVM, so CI skips it, and it waits on log lines
  because nothing can stand in for Firecracker. `vm:prove` never hibernates; a probe with a short
  idle timeout (a background process survives, an open connection keeps the VM running) would
  cover it in the real app.
- **Getting to warm.** A restored VM still starts Claude (about 0.4 s). Keeping the Claude process
  across hibernation needs stdio that can be reattached after a restore, not ssh.
