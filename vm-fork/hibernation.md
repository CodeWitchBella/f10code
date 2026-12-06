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

## Agreed design

Decided on 2026-12-06. Each item is still to build; remove it when it ships.

- **Invalidation: cold-boot on any change.** Record the Firecracker binary, kernel, rootfs, Claude
  drive and VM size next to the snapshot, like the image's `.inputs` files. On any difference at
  restore, delete the snapshot and cold-boot. A restore reopens those files by path, and packaged
  servers rebuild the default image on their own
  ([`VmImageUpdater`](../apps/server/src/vm/VmImageUpdater.ts)), so restoring over a changed rootfs
  would run the guest over a disk that changed under its page cache. Keeping old Claude drives or
  holding image updates back for snapshots was rejected: a cold boot loses only what the idle stop
  lost before hibernation. A Claude drive the server removed should already fail the restore into
  a cold boot (untested).
- **Limits: 7 days and 32 GiB.** Drop snapshots older than 7 days, and keep all snapshots together
  under 32 GiB by dropping the oldest first. Fixed values, not settings. A dropped VM cold-boots,
  as it did before hibernation.
- **Free space: evict, then stop.** Before writing, make room for the memory size plus a margin on
  the T3 home's disk, which usually holds T3 Code's database too: drop the oldest other snapshots
  until it fits, and stop the VM the old way when it still doesn't.
- **Guest clock: chrony on ptp_kvm.** The clock stops while hibernated (after a weekend the guest is
  two days behind: old commit dates, failing certificate checks). Add chrony to the rootfs with
  `/dev/ptp0` as its only source, tuned to sample often and step at any offset. ptp_kvm (built into
  the guest kernel) reads the host's clock through KVM itself, so it opens no route out of the
  guest, and it also fixes drift in a running VM. The restore doesn't wait for the clock: the first
  second or two after a restore may still have the old time. Unverified: that `/dev/ptp0` appears
  under Firecracker, and how long the step takes.
- **Server stop hibernates every VM.** At shutdown, snapshot all VMs in parallel, including those
  with open ssh sessions or proxy connections, since those close with the server anyway. VMs not
  done after 15 s stop the old way. A snapshot is written under a temporary name and renamed when
  complete, so one cut off by a killed shutdown is never restored. Rewrite the bullet in
  [design.md](design.md) that rejects hibernating across restarts.
- **Diff snapshots.** A full snapshot writes all of the guest's RAM (4 GiB by default, for about
  260 MiB used) on every hibernate, which also tightens the size cap and the shutdown limit. Use
  Firecracker's dirty-page tracking and diff snapshots. Open points for the prototype: a diff needs
  its base memory file, which today's rule deletes before the guest runs, so the base must stay on
  disk under a name that is never restored without its diff; the first hibernate after a cold boot
  is still a full write (punching holes over zero pages took 1.5 s and left 267 MiB); and the cost
  of dirty-page tracking on a running guest.
- **State and UI: a field on `stopped`.** `VmRuntime.state` derives a hibernated flag from
  `<thread>/hibernation/`, and `VmState`'s `stopped` gets an optional field for it, so a client
  older than the server still decodes it as **Stopped**
  ([`contracts/src/vm.ts`](../packages/contracts/src/vm.ts)). New copy needs translations.
- **Measure on a real disk.** The 2.5–2.75 s snapshot was written to tmpfs. Measure it, and a
  shutdown of several VMs, on the T3 home's disk. Also measure the first reply after a restore
  against an idle-stopped VM and a running one; the roadmap expects about 1.5 s.
- **Docs.** Add the snapshot rule (used once, never alongside a cold boot) and the connection rule
  to [18_vm-threads.md](../docs/internals/18_vm-threads.md), since code that touches the data disk
  or vsock must keep them.

## Watching real use

- **Pinned VMs.** A Claude `run_in_background` task holds its session, and so a lease, for up to 4
  silent hours, and a guest keep-alive connection through the proxy (an HTTP client pool, a dev
  server polling an allowlisted host) holds the VM forever; either keeps it from hibernating. No
  policy yet: the runtime logs "Kept an idle VM running" at each idle timeout, so watch for it
  before capping background tasks or forcing a hibernate.

## Smaller follow-ups

- **A slow failed restore.** A restored guest whose sshd doesn't answer waits out the 30 s boot
  timeout before the cold boot. sshd answered within 60 ms in every restore so far, so restores
  could use a much shorter timeout.
- **Connections in flight at the pause.** Pausing stops the vCPUs, not Firecracker's device
  thread, so a guest connection already queued could reach the proxy socket after the check. The
  check after the snapshot catches one that lands during it; one landing later is reset by the
  restore and fails one request in the guest. Untested.
- **Many VMs at once.** VMs that go idle together each write their snapshots at the same time,
  and nothing spaces those writes out. Diff snapshots shrink this.
- **Servers sharing a T3 home.** A snapshot names the vsock path of the server that took it,
  which comes from its state directory. Another server's restore of it should fail and cold-boot,
  losing what ran but not the disk. Untested.
- **Coverage.** The runtime's hibernate test needs KVM, so CI skips it, and it waits on log lines
  because nothing can stand in for Firecracker. `vm:prove` never hibernates; a probe with a short
  idle timeout (a background process survives, an open connection keeps the VM running) would
  cover it in the real app.
- **Getting to warm.** A restored VM still starts Claude (about 0.4 s). Keeping the Claude process
  across hibernation needs stdio that can be reattached after a restore, not ssh.
