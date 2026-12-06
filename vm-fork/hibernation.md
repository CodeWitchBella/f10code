# Hibernating idle VMs

An idle VM thread is saved instead of stopped: the runtime snapshots its memory, and the next
start restores it, so a database or dev server the agent left running is still there. An MVP is on
the `vm-hibernate` branch, not yet in `vm-threads`. [roadmap.md](roadmap.md) has the measurements
and why. This file is what's left; remove an item when it ships.

## What's built

- At the idle timeout the runtime syncs the guest's disks and pauses it. A VM with an ssh session
  (a runtime lease) or a guest connection through the proxy socket keeps running, since a restore
  drops both. Otherwise the runtime writes a snapshot to `<thread>/hibernation/` and kills
  Firecracker.
- Snapshots are diffs: VMs boot and load with `track_dirty_pages`, and a snapshot writes only the
  pages dirtied since the boot or the last snapshot into `hibernation/memory`. After a cold boot
  that's a sparse file of the touched pages (0.1–0.3 s, 0.2–0.6 GiB, against 1.9 s for a full
  4 GiB). A restored VM keeps `memory` mapped, and its next diff is written into that same file
  (0.05–0.6 s): Firecracker maps it private and doesn't truncate a file of the right size, so no
  merge step. Tracking cost nothing measurable.
- `hibernation/vmstate` alone makes a VM restorable. It's written as `vmstate.pending` and renamed
  when complete, and the next start loads it paused, deletes it, then resumes the guest, so a
  snapshot is used once and never outlives a cold boot; either would corrupt the guest's file
  system. A failed restore cold-boots.
- A cold boot or Force stop deletes the whole directory. A stop by any other way (a crash, a
  hibernate that fails or runs out of time) deletes `memory` too. A VM that keeps running after a
  failed snapshot writes full ones from then on, since a diff needs `memory` as its base.
- A restore reopens the boot's files by path and keeps its config, and packaged servers rebuild the
  default image on their own ([`VmImageUpdater`](../apps/server/src/vm/VmImageUpdater.ts)), so
  restoring over a changed rootfs would run the guest over a disk that changed under its page
  cache. Each boot records what it ran over in `hibernation/inputs`, written before the snapshot:
  the Firecracker binary, kernel, rootfs, project layer and Claude drive, each by path, inode,
  size and mtime (image files and drives land by rename, so a change is a new inode; no hashing a
  1.2 GiB rootfs; no device number, which btrfs, overlay and NFS may change across reboots), plus
  the data disk and vsock paths, boot args, VM size, and the host kernel and CPU model, since
  Firecracker restores onto neither a changed kernel nor a changed CPU. The vsock path comes from
  the server's state directory, so another server sharing the T3 home cold-boots it. A start whose
  record is missing or differs from what a cold boot would use now, including a removed Claude
  drive, logs which inputs changed and cold-boots. The load reopens the files, so the check runs
  again while the loaded VM is paused, and a difference fails the restore into a cold boot. Keeping
  old Claude drives or holding image updates back for snapshots was rejected: a cold boot loses
  only what the idle stop lost before hibernation.
- The server stop (its shutdown signal, or the runtime closing) hibernates every running VM in
  parallel through the same steps, including those with ssh sessions or proxy connections, which
  end with the server anyway. After the guest `sync` it SIGKILLs the sessions of spawned commands
  in the guest, since a mid-turn Claude process would otherwise outlive the restore beside the one
  recovery starts for the interrupted turn. From the stop on, a start fails instead of taking the
  snapshot. A boot already under way finishes and hibernates too if time is left. One not done
  15 s after the stop began is killed and its directory dropped, and a server killed mid-snapshot
  leaves only `vmstate.pending`, which the next start discards. Room checks run one at a time, and
  a snapshot that fits reserves its VM's memory size, less what its directory has grown since,
  until it ends, so VMs hibernating at once never count the same free space. A snapshot cut off
  part way makes the next one full, since it may have consumed the dirty-page bitmap.
- The guest's clock, which stops while hibernated, follows the host's: ptp_kvm, built into the
  guest kernel, gives it `/dev/ptp0`, the host's clock read through KVM, so no route out. `t3-init`
  runs linuxptp's `phc2sys -s /dev/ptp0 -c CLOCK_REALTIME -O 0 -S 0.1 -R 4` as the `clock` user
  with only `CAP_SYS_TIME`; `/dev/ptp0` is `root:clock 0660`, so the agent can neither open it nor
  set the time; its warnings go to the serial console. Without a usable `/dev/ptp0` it logs once and skips, since `supervise` would restart a
  failing service every second. After 65 s hibernated the guest was 65.1 s behind and was stepped
  0.45–0.51 s after the restore began, then read the same as after a cold boot (within the ~65 ms
  ssh round trip measured over); the restore doesn't wait for it. Idle, it used no measurable CPU
  in 10 s (0.05 % of a core in the prototype). chrony, the first choice, never corrected the clock
  in 90 s with its defaults (readings from before the snapshot disagree with new ones until they
  age out), took 1.9 s tuned at three times the CPU, and is 7.5 MB of packages against 1 MB. The
  runtime's KVM hibernate test checks the guest's clock is stepped after a 1 s gap (the snapshot
  alone freezes it for less than an exec takes). Untested: a host whose clocksource isn't `tsc`,
  such as a cloud VM.
- A request that arrives during a hibernate waits for it; the VM then resumes, `vmstate.pending`
  is dropped and `memory` stays the base of the next diff.
- `memory` only grows until the next cold boot (1–1.7 GiB after heavy turns, up to the RAM size).
  Writing into the loaded-from file relies on Firecracker 1.18 code, commented but undocumented,
  and diff snapshots are a developer preview. A Firecracker change cold-boots through
  invalidation; the runtime's KVM test runs the cycle, so it catches a bump that changes this.
- Measured on the T3 home's disk (btrfs on LUKS), 4 GiB guest, through the runtime (medians of 5):
  a hibernate takes 0.24 s after a cold boot (214 MiB written), 0.16 s after a restore and a light
  turn, 0.37 s after 500 MiB of guest writes; the guest `sync` (one ssh round trip, about 85 ms) is
  its largest fixed cost. A restore answers its first exec 0.12 s after the start (0.18 s with the
  memory file out of the host's page cache), against 0.42 s for a cold boot; restored memory is
  faulted in on first touch, so reading 500 MiB of it takes about 0.4 s. A server stop with 4 VMs
  hibernated all of them in 0.75–0.95 s (300–800 MiB dirtied each) and 2.1–3.2 s (1.8 GiB each).
  In the real app with Haiku, the first reply came 1.4 s after sending to a running VM whose Claude
  session was released, 1.6 s to a restored one, and 2.5 s to a cold-booted one (medians of 7).
- Limits, fixed in [`hibernationLimits.ts`](../packages/vm-firecracker/src/hibernationLimits.ts):
  at server start and hourly, snapshots older than 7 days are dropped, and so is a `memory` no
  snapshot or running VM needs any more. Before a snapshot, all hibernation directories stay
  under 32 GiB of allocated blocks with this VM's file at its full memory size, and the T3 home's
  disk, which usually holds T3 Code's database too, keeps the memory size plus 2 GiB free. That
  ignores what its `memory` already holds: on btrfs, rewriting a file's extents takes new space.
  The oldest snapshots by `vmstate` mtime go first, leftovers before them; if it still doesn't
  fit, the VM stops the old way. A dropped VM cold-boots, as it did before hibernation. Running
  VMs' `memory` counts but is never dropped, including one another server sharing the T3 home
  runs (its record names a live Firecracker).
- A drop takes the other thread's lock only if it's free, and skips it otherwise: one that holds
  it is starting or hibernating, and waiting would deadlock two VMs hibernating at once. Under the
  lock it checks again that the VM isn't running and `vmstate` is the one measured. An `id-<hash>`
  directory no thread on this server resolves to has no lock to take, so it only counts. As a
  guard, a VM whose `memory` base has gone writes a full snapshot instead of a diff.
- `VmState`'s `stopped` carries `hibernated: true` while `hibernation/vmstate` exists, optional so
  an older client still shows **Stopped**. The runtime publishes a change wherever `vmstate` comes
  or goes (hibernate, restore, cold boot, Force stop, expiry and eviction), and the thread header
  shows **VM · Hibernated**. Force stop is only offered for a run that ignores Stop, so a
  hibernated VM's way out without a turn is Delete VM.

## Agreed design

Decided on 2026-12-06. Each item is still to build; remove it when it ships.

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
  and nothing spaces those writes out: four at once took 0.43–0.76 s each against 0.1–0.2 s alone.
- **Coverage.** The runtime's hibernate test needs KVM, so CI skips it, and it waits on log lines
  because nothing can stand in for Firecracker. `vm:prove` never hibernates; a probe with a short
  idle timeout (a background process survives, an open connection keeps the VM running) would
  cover it in the real app. The switch to full snapshots after a failed one, and a second diff
  into a cold-booted VM's file, have no test.
- **A 5 s grace before SIGKILL.** The desktop app
  ([`DesktopBackendManager`](../apps/desktop/src/backend/DesktopBackendManager.ts)) and the
  server's update and restart path
  ([`serviceLauncher.ts`](../apps/server/src/serviceLauncher.ts)) both SIGKILL the server 5 s
  after asking it to stop, before the 15 s limit; VMs still hibernating then cold-boot. A stop of
  4 VMs with 1.8 GiB dirtied each took at most 3.2 s, so raise either only if real stops come
  close. Untested through those two paths themselves.
- **Getting to warm.** A restored VM still starts Claude (about 0.4 s). Keeping the Claude process
  across hibernation needs stdio that can be reattached after a restore, not ssh.
