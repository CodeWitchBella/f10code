# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Older launchers give a trial a fixed deadline, and a fix to it never reaches a service that already
runs one. So a launcher that waits for migrations says so in its context, and without that the
staged target's preflight refuses a remote update that is likely to outlast the deadline and points
at `t3 update --yes`. Do not infer this from the protocol, which did not change, or from the
installed unit: a committed update repoints the unit while the old launcher keeps running. The first
nightlies that wait do not say so and are treated like older launchers. That refuses only a retry
after a timeout, since they have already run the migrations that are too slow. A local
`t3 update` passes the same arguments, but must never be refused this way: it has no deadline and is
the way out. Only the server's own request runs the preflight with the launcher's context and no
agent thread id. A local update clears the context, but older CLIs pass on what their shell
inherited. T3 terminals and most agents set the thread id, which covers those; an agent shell that
does not can still be refused, so the message says to use a terminal outside T3 Code.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Under f10-gateway (packaged Linux)

The unit starts [f10-gateway](../../nix/f10-rtc-native/gateway/src/service.rs), which runs the
launcher fenced as its child. The gateway owns the unit: `f10 service …` execs `f10-gateway
service …`, and nothing in Node writes it. The unit names a gateway Node can never write: the
`.deb`'s copy in `/usr/lib/f10code-server`, or `<home>/gateway/bin/f10-gateway`, which only
[the installer](../../scripts/f10-install.sh) extracts straight from the checksum-verified archive
into that hidden dir (never through a runtime or staging dir, which Node can write), or which the
gateway replaces itself (below).

- Remote updates move only the server child. The launcher named in the unit moves only on
  `f10 update` or `f10 service install` from a host terminal, so with a gateway unit it never
  catches up on its own; the launcher-protocol rule above matters more here.
- The same rule holds for the [link protocol](../../nix/f10-rtc-native/gateway/src/run/link.rs)
  between Node and the gateway, both ways: an update moves Node first and the gateway after it, and
  re-running the installer leaves the old launcher in the unit until `f10 service install`. Each side offers a range. If the
  ranges don't meet, the gateway keeps running and logs what to run, or exits for systemd when its
  own file was already replaced.
- The service logs to the journal (`journalctl --user -u f10code.service`), not to
  `boot-service.log`: systemd and `f10 service` write from outside the fence, and Node could make a
  file under `<home>/userdata` a symlink to any file of the user.
- A link carries one Node, so the launcher passes it to one child and then exits with
  `GATEWAY_RELINK_EXIT_CODE`; the gateway restarts it on a fresh link and it resumes from the
  durable state below. Every trial and every rollback therefore starts in a new launcher process.
- A service installed before the gateway cannot run a packaged server: preflight refuses the update
  and says to run `f10 service install` on the host. There is no other migration.
- Code from the feed runs only after someone asks for the update. Hourly staging downloads, checks and
  unpacks a new release, but unlike upstream leaves its preflight for the request: otherwise whoever
  holds the feed would run code on every server within the hour. Such a runtime has no
  `.install-complete`, so neither the launcher nor its recovery from a lost state file starts it.
- `.deb` installs pin nothing and do not self-update; apt replaces the runtime and the gateway.

### The gateway updates itself

Node delivers the update and is assumed hostile, so the gateway believes only
[our signature](../../nix/f10-rtc-native/gateway/src/update/release.rs) (RFC 10073 ML-DSA-87 with ECDSA
P-384, on a small manifest beside the release's archives). Once its own update is committed, a new
server puts the manifest beside its runtime and names its version. The gateway reads everything once,
keeps its own copy where Node can't reach it, and continues as the new program in the same process, so
no unit changes and a foreground `f10 serve` updates too.

- **No key, no updates.** [`release-keys.txt`](../../nix/f10-rtc-native/gateway/src/update/release-keys.txt)
  lists who may sign. While it lists nobody, a gateway doesn't offer to take updates and Node never
  stages one. The key pair in the tests is published in the RFC: a build with the `test-trust` feature
  installs what anyone signed, and the release build refuses that feature.
- **Only the archive install,** and not where the managed policy turns updates off. apt, the Flatpak and a
  checkout replace the gateway themselves. The packages still carry the signed manifest, which tells their
  gateway its version.
- **The installer puts the manifest in place before the gateway.** A gateway that starts without it records
  that it is of unknown age, so a server could then hand it any signed release, however old.
- **Nothing takes over while the state isn't saved.** The next program reads it from disk, where a device
  that was just revoked would still be allowed, and Node can fill the disk at that moment. So the program is
  only swapped after Node stopped and the state was written. Until that works, the running gateway stays,
  starts Node again and shows both warnings.
- **An update ends what the old Node left running,** or it would keep the old gateway's fence. That is the
  rest of `f10code.service`'s own cgroup, as with a restart of the service; VMs and agent scopes have units
  of their own. In a foreground `f10 serve` the cgroup belongs to the user's terminal, so nothing is ended
  there: a fence fix reaches such processes only once they end.
- **The floor guards only what Node stages, never a start.** It is the release commit's time, so
  rebuilding an old commit is no way back. It rises only once a server connected to the new gateway, and
  only a terminal lowers it: with a record it can't read, a gateway takes no updates. Moving from Nightly
  to Stable therefore keeps the newer gateway until Stable catches up, which a server must accept silently.
- **A trial ends at the first compatible HELLO.** Without one it is taken back, after three starts or five
  minutes, unless a terminal installed another program meanwhile. The record of it is not in
  `gateway.json`: the previous gateway refuses fields it doesn't know. A new gateway must not write a new state field before its trial is over, for the same reason.
- **HELLO and STAGE_UPDATE never change their encoding.** With them a server stages the gateway that ends a
  protocol mismatch.
- **Not covered:** a signed program that passes its self-check and then dies before it counts the start.
  Only the installer repairs that.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. The launcher copies the main file
   under a WAL read transaction while the server runs, reflinking it on Linux when the filesystem
   can. A reflink costs time per extent, so cloning a fragmented database can take as long as
   copying it; neither should count as downtime. The space check only covers a clone, so a failed
   reflink falls back to the offline copy instead of a full copy beside the live server. Before
   the clone, the launcher retries a best-effort checkpoint up to the snapshot. This makes it
   unlikely that a later checkpoint writes the main file mid-clone, which on XFS stalls every
   reader behind the clone. A long-running older reader can still prevent it, and the clone goes
   ahead anyway because correctness comes from the WAL. The offline backup clones after the stop
   where a clone can't run beside the server: macOS `cp -c`, XFS before Linux 6.7 and btrfs
   before 6.10, which block every read for the whole clone. The launcher copies the WAL after
   shutdown and checks that SQLite sees the same page count and latest event as the stopped
   database; a failed check falls back to an offline copy.
   Never overwrite a published snapshot on retry. Files outside SQLite (such as attachments) are
   outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
   Migrations scale with the database, so the trial reports `migrating` while they run and the
   launcher restarts its deadline on each report. Launchers that predate the report ignore it.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. A restore that runs
   out of space waits and retries inside the launcher: exiting would use up the service manager's
   restart limit and leave the service down after space is freed. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## Who picks the version

A client asks for its own version, or the one its feed names. The background service installs exactly
that. A desktop app installs the newest build its own feed has instead: a Flatpak can be published
later than the release, or never for one architecture, and only the host knows its track, architecture
and feed. So clients don't look up a Flatpak's version to update it, and when there is nothing newer
the host answers with the version it already runs. A track switch still insists on its release,
because that is the one whose migrations were checked against the host's database.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).
