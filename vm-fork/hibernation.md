# Hibernating idle VMs

An idle VM thread is saved instead of stopped: the runtime snapshots its memory, and the next start
restores it, so a database or dev server the agent left running is still there. This file records
what's built and why, and what's left; the invariants code must keep are in
[18_vm-threads.md](../docs/internals/18_vm-threads.md#hibernation).

## Why

- **The idle stop was what killed an agent's services.** Claude Code runs each Bash call in its own
  session, so the `pkill --session` that stops Claude on session release never reaches them: `&`,
  `nohup` and `setsid` processes all survived it in a test (on the host, the release killed all
  three). Only the idle stop ended them.
- **Measured before the MVP**, on one VM (4 GiB RAM, about 260 MiB used): pause 7 ms, full
  snapshot 2.6–3.4 s, restore until sshd answered 36 ms against a 303–406 ms cold boot. Background
  processes, in-guest connections and the page cache survived; a connection held to the host
  closed at restore. What's built writes diffs instead; its numbers are below.

## What's built

- At the idle timeout the runtime syncs the guest's disks and pauses it. A VM with a guest agent
  connection (a runtime lease) or a guest connection through the proxy socket keeps running, since a restore
  drops both. Otherwise the runtime writes a snapshot to `<thread>/hibernation/` and kills
  Firecracker.
- Snapshots are diffs: VMs boot and load with `track_dirty_pages`, and a snapshot writes only the
  pages dirtied since the boot or the last snapshot into `hibernation/memory`. After a cold boot
  that's a sparse file of the touched pages (written in 0.1–0.3 s, 0.2–0.6 GiB, against 1.9 s for a
  full 4 GiB). A restored VM keeps `memory` mapped, and its next diff is written into that same
  file (in 0.05–0.6 s): Firecracker maps it private and doesn't truncate a file of the right size,
  so no merge step. Tracking cost nothing measurable. A VM's snapshots are full from any failed or
  cut-off one on (it may have consumed the dirty-page bitmap), and whenever `memory` has gone,
  since a diff restores only over its base.
- A failed restore cold-boots. A restored guest's agent gets 5 s to answer, not a boot's 30 s: it
  is already listening, and sshd before it answered within 60 ms in every restore measured.
  Untested, since no test can silence a restored guest's agent. The rules that keep a snapshot from outliving its disk are in
  [18_vm-threads.md](../docs/internals/18_vm-threads.md#hibernation).
- Every stop but a hibernate, including Force stop, a crash, and a hibernate that fails or runs out
  of time, deletes `hibernation/`. **Stop VM** in the thread menu is the way back from
  **Hibernated** that keeps the disk: it stops a running VM or drops a hibernated one's snapshot,
  and refuses while a run is active, as Delete VM does. Force stop was no fit, since it's offered
  only for a run that ignores Stop and settles that run.
- A restore keeps the boot's config and reopens its files by path, and packaged servers rebuild the
  default image under the same paths on their own
  ([`VmImageUpdater`](../apps/server/src/vm/VmImageUpdater.ts)), so restoring over a changed rootfs
  would run the guest over a disk that changed under its page cache. Each boot records what it ran
  over in `hibernation/inputs`
  ([`hibernationInputs.ts`](../packages/vm-firecracker/src/hibernationInputs.ts)), identified by
  path and stat, not hashes, so a 1.2 GiB rootfs is never read. That includes the host kernel and
  CPU model, since Firecracker restores onto neither a changed kernel nor a changed CPU. The vsock
  path comes from the server's state directory, so another server sharing the T3 home cold-boots
  it. A start whose record is missing or differs from what a cold boot would use now logs which
  inputs changed and cold-boots. The load reopens the files, so the check runs again while the
  loaded VM is paused, and a difference fails the restore into a cold boot. Keeping old Claude
  drives or holding image updates back for snapshots was rejected: a cold boot loses only what the
  idle stop lost before hibernation.
- The server stop (its shutdown signal, or the runtime closing) hibernates every running VM in
  parallel through the same steps, including those with agent connections or proxy connections, which
  end with the server anyway. After the guest `sync` it SIGKILLs the sessions of spawned commands
  in the guest, since a mid-turn Claude process would otherwise outlive the restore beside the one
  recovery starts for the interrupted turn. From the stop on, a start fails instead of taking the
  snapshot. A boot already under way finishes and hibernates too if time is left. One not done
  15 s after the stop began is killed and its directory dropped, and a server killed mid-snapshot
  leaves only `vmstate.pending`, which the next start discards.
- The guest's clock, which stops while hibernated, follows the host's: ptp_kvm, built into the guest
  kernel, gives it `/dev/ptp_kvm`, the host's clock read through KVM, so no route out. At each
  restore Firecracker's VMClock device wakes a `poll` on `/dev/vmclock0`, and the guest agent
  ([`clock.rs`](../native/vm-agent/src/clock.rs)) steps the clock from `/dev/ptp_kvm` there and
  then. Before that, the first command after a restore read a clock behind by the whole hibernation
  (5.1 s after 5 s) until `phc2sys` stepped it 0.45–0.51 s in, after the host's first commands and
  Claude's start; now it reads within a few ms of the host's. Nothing makes the host wait for the
  step, but it lands at the resume and the first command comes ~0.1 s later. The device's counters
  stayed 0 and its flags read 0 after a restore, so only the `poll` is relied on. Between restores
  `t3-clock.service` keeps the clock on the host's: linuxptp's `phc2sys` as the `clock` user with
  only `CAP_SYS_TIME`; a udev rule makes the device `root:clock 0660`, so the `agent` user can
  neither open it nor set the time, and starts the unit only when the device exists; its warnings go
  to the serial console. Idle, it used no measurable CPU in 10 s (0.05 % of a core in the
  prototype). chrony, the first choice, never corrected the clock in 90 s with its defaults
  (readings from before the snapshot disagree with new ones until they age out), took 1.9 s tuned at
  three times the CPU, and is 7.5 MB of packages against 1 MB. systemd has no hook for this: a
  snapshot is invisible to the guest's systemd, and the guest kernel (6.18) sends no uevent for
  VMGenID, which only reseeds its RNG. The runtime's KVM hibernate test checks the first command
  after a 1 s gap reads the host's time. Untested: a host whose clocksource isn't `tsc`, such as a
  cloud VM.
- Claude sleeps in the hibernated VM instead of ending. Its guest agent session is detachable
  (protocol 2): the agent keeps the process and the last 4 MiB of each output stream when the
  connection drops, and the host reattaches by session id after a restore, replaying what it
  missed in both directions. The runtime's persistent process holds a lease from a turn's start
  until the session manager's idle timeout, which now calls the session's `sleep` in place of
  releasing it and hibernates the VM at once; writes between turns (a model change, a rename)
  restore the VM without holding it. A cold boot, **Stop VM**, a dropped snapshot or a server stop
  ends the process, and the next turn finds it gone and resumes a new one. The agent ends a session
  nobody reattaches within 30 s of running time (hibernated time doesn't count), and since a
  restarted agent can't reattach to anything, its unit no longer keeps processes across restarts
  (`KillMode=process` is gone). Claude Code keeps an MCP `subscriptions/listen` request open
  through the proxy for its whole life, so connections on the MCP route no longer keep an idle VM
  running; Claude's lease covers its MCP use. The idle timeout dropped from 10 to 2 minutes, since
  hibernating is now cheaper than Claude's old restart. `vm:prove` checks that a turn after the
  hibernate runs in the same Claude process.
- A request that arrives during an idle hibernate waits for it; the VM then resumes,
  `vmstate.pending` is dropped and `memory` stays the base of the next diff.
- `memory` only grows until the next cold boot (1–1.7 GiB after heavy turns, up to the RAM size).
  Writing into the loaded-from file relies on Firecracker 1.18 code, commented but undocumented,
  and diff snapshots are a developer preview. A Firecracker change cold-boots through
  invalidation; the runtime's KVM test runs the cycle, so it catches a bump that changes this.
- Measured on the T3 home's disk (btrfs on LUKS), 4 GiB guest, through the runtime (medians of 5,
  over ssh, before the guest agent):
  a whole hibernate, guest `sync` included, takes 0.24 s after a cold boot (214 MiB written),
  0.16 s after a restore and a light turn, 0.37 s after 500 MiB of guest writes; the `sync` (one
  ssh round trip, about 85 ms) is its largest fixed cost. A restore answers its first exec 0.12 s
  after the start (0.18 s with the memory file out of the host's page cache), against 0.42 s for a
  cold boot; restored memory is faulted in on first touch, so reading 500 MiB of it takes about
  0.4 s. A server stop with 4 VMs hibernated all of them in 0.75–0.95 s (300–800 MiB dirtied each)
  and 2.1–3.2 s (1.8 GiB each). In the real app with Haiku, the first reply came 1.4 s after
  sending to a running VM whose Claude session was released, 1.6 s to a restored one, and 2.5 s to
  a cold-booted one (medians of 7).
- Limits, with their numbers fixed in
  [`hibernationLimits.ts`](../packages/vm-firecracker/src/hibernationLimits.ts): at server start
  and hourly, snapshots older than 7 days are dropped, and so is a `memory` no snapshot or running
  VM needs any more. Before a snapshot, all hibernation directories stay under 32 GiB of allocated
  blocks with this VM's file at its full memory size, and the T3 home's disk, which usually holds
  T3 Code's database too, keeps the memory size plus 2 GiB free. That ignores what its `memory`
  already holds: on btrfs, rewriting a file's extents takes new space. Room checks run one at a
  time, and a snapshot that fits reserves its VM's memory size, less what its directory has grown
  since, until it ends, so VMs hibernating at once never count the same free space. The oldest
  snapshots by `vmstate` mtime go first, leftovers before them; if it still doesn't fit, the VM
  stops the old way. A dropped VM cold-boots, as it did before hibernation. Running VMs' `memory`
  counts but is never dropped, including one another server sharing the T3 home runs (its record
  names a live Firecracker).
- A drop takes the other thread's lock only if it's free, and skips it otherwise: one that holds
  it is starting or hibernating, and waiting would deadlock two VMs hibernating at once. Under the
  lock it checks again that the VM isn't running and `vmstate` is the one measured. An `id-<hash>`
  directory no thread on this server resolves to has no lock to take, so it only counts.
- `VmState`'s `stopped` carries `hibernated: true` while `hibernation/vmstate` exists, optional so
  an older client still shows **Stopped**; the thread header shows **VM · Hibernated**.

## Watching real use

- **Pinned VMs.** A Claude `run_in_background` task holds its session, and so a lease, for up to 4
  silent hours, and a guest keep-alive connection through the proxy (an HTTP client pool, a dev
  server polling an allowlisted host) holds the VM forever; either keeps it from hibernating. No
  policy yet: the runtime logs "Kept an idle VM running" at each idle timeout, so watch for it
  before capping background tasks or forcing a hibernate.

## Smaller follow-ups

- **Connections in flight at the pause.** Pausing stops the vCPUs, not Firecracker's device
  thread, so a guest connection already queued could reach the proxy socket after the check. The
  check after the snapshot catches one that lands during it; one landing later is reset by the
  restore and fails one request in the guest. Untested.
- **Many VMs at once.** VMs that go idle together each write their snapshots at the same time,
  and nothing spaces those writes out: four at once took 0.43–0.76 s each to write against 0.1–0.2 s
  alone.
- **Coverage.** The runtime's hibernate test needs KVM, so CI skips it, and it waits on log lines
  because nothing can stand in for Firecracker. `vm:prove` hibernates the real app's VM with a
  1-minute idle timeout: a polling TLS connection through the proxy keeps it running, and once that
  ends a background process survives the hibernate and restore. The switch to full snapshots after
  a failed one, and a second diff into a cold-booted VM's file, have no test.
- **A 5 s grace before SIGKILL.** The desktop app
  ([`DesktopBackendManager`](../apps/desktop/src/backend/DesktopBackendManager.ts)) and the
  server's update and restart path
  ([`serviceLauncher.ts`](../apps/server/src/serviceLauncher.ts)) both SIGKILL the server 5 s
  after asking it to stop, before the 15 s limit; VMs still hibernating then cold-boot. A stop of
  4 VMs with 1.8 GiB dirtied each took at most 3.2 s, so raise either only if real stops come
  close. Untested through those two paths themselves.
