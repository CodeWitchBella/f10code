# VM threads

A VM thread runs its agent and terminals in a Firecracker microVM on the server's host
([user guide](../user/vm-threads.md)). Treat the guest as hostile. Everything it can reach on the
host is a route the server built for it, and each route decides from the VM it comes from, never
from what the guest sends, except for the tokens of [login VMs](#login-vms). The runtime and proxy live in [`packages/vm-firecracker`](../../packages/vm-firecracker);
the server wires them in [`apps/server/src/vm`](../../apps/server/src/vm). Why the design rejected
other approaches, and the open work, are in [`vm-fork/`](../../vm-fork/README.md).

## The boundary

- **Two isolation levels, the stronger the host allows, picked per start.** **Isolated** where
  user namespaces work and the user has 65,536 subordinate ids: Firecracker runs as a subordinate uid of its slot's, in a bubblewrap jail,
  under Landlock ([below](#isolated-vms)). **Contained** otherwise, only where systemd sandboxes a
  user unit: Firecracker runs as the server's OS user in that sandbox, under Landlock. With none
  possible a start refuses, naming the fix. `chooseIsolation` in
  [`launcher.ts`](../../packages/vm-firecracker/src/launcher.ts) decides from the launcher's
  `probe`; `chooseHome` in
  [`FirecrackerVmRuntime.ts`](../../packages/vm-firecracker/src/FirecrackerVmRuntime.ts) applies it.
  Firecracker's seccomp filters apply at both levels, and before them, while it builds or restores
  a VM, a `@system-service` allowlist without `@keyring` (contained, Firecracker runs as the user,
  whose keyrings it would reach) that the launcher installs just before it execs Firecracker
  ([`seccomp.rs`](../../nix/f10-vm-launch/src/seccomp.rs)): booting and restoring a snapshot,
  whose `vmstate` the VM's own uid can write, run under that filter alone. [SECURITY.md](../../SECURITY.md) records what
  each leaves in reach of an escape.
- **Both levels start through `f10-vm-launch`.** The launcher is pinned, fixed-purpose and
  never general: it runs only the pinned bwrap and Firecracker, checked against sha256s built into
  it, and builds their arguments itself (on Ubuntu its AppArmor profile grants it user namespaces,
  so a pass-through would be a bypass). The pin is no boundary against the caller, who can rewrite
  their own Firecracker between the check and the exec; it only keeps a root-installed launcher
  from running other programs under its profile beyond what ptrace of it allows anyway. It ships in each image folder beside the Firecracker and
  bwrap it pins. On Ubuntu it also ships as the `f10code-vm-launcher` package from
  F10 Code's apt repository (`packaging/apt/`), at `/usr/libexec/f10-vm` with its AppArmor
  profile, so `apt upgrade` keeps it current. That root install wins while it is root's and not
  group- or world-writable, and its `probe` reports a version in the server's
  `COMPATIBLE_LAUNCHER_VERSIONS` and the server's Firecracker and bwrap pins. The server judges
  compatibility, not the launcher, and by version rather than sha256 so a server accepts any
  build of a compatible launcher: bumping its Cargo version is what retires old installs. Otherwise
  the image folder's copy runs, which the restricted host then refuses, and the refusal names the
  apt fix. Landlock is
  required: without it the launcher refuses, and so does the level choice. Its exit codes 64 to 72
  (`main.rs`) become boot errors that say which step failed.
- **F10 Code sets up nothing as root.** The only root step is the user's own
  `apt install` of `f10code-vm-launcher`, from the repository they enabled; apt verifies it and
  then keeps it current with the app. Availability names that command and the repository; the
  server never prints a script for root or writes apt sources.
- **A transient user unit.** Isolated and contained, each VM is a transient
  `f10-vm-<id>.service` in the user manager over D-Bus
  ([`systemdUnits.ts`](../../packages/vm-firecracker/src/systemdUnits.ts)), with the thread
  directory as its working directory. It starts through `env -i`: a unit inherits the user
  manager's whole environment (SSH agent, session bus, display), and the process an escape lands
  in must hold none of it. The same goes for keyrings: the user manager's units inherit the user's
  session keyring, which a process keeps across `setresuid`, so the unit has `KeyringMode=private`
  and the isolated launcher joins an empty session keyring as the VM's uid. Contained, it gets `VM_UNIT_SANDBOX` ([`vmLayout.ts`](../../packages/vm-firecracker/src/vmLayout.ts)) inside a user namespace
  of the user's own uid (a user manager namespaces only there), with only the thread directory
  writable and no `PrivateTmp=`, which would hide a T3 home under `/tmp`. Isolated, its only
  property is `UMask=0007`: every `VM_UNIT_SANDBOX` property breaks `newuidmap` in a user unit
  (no_new_privs, or the user namespace systemd makes), and the launcher's jail stands in for them.
  Where AppArmor blocks user namespaces (stock Ubuntu), systemd silently drops a user unit's mount
  sandbox, so `contained` refuses there (the probe's `containedSandbox`). It also refuses below
  Landlock ABI 9: running as the user, only `RESOLVE_UNIX` keeps it from connecting to the user
  bus (whose `StartTransientUnit` runs code as the user) and `docker.sock`, and only the signal
  scope (ABI 6) from signalling the user's processes. MainPID is the launcher's,
  not Firecracker's: nothing in the runtime reads it, and a stop ends the whole unit. A server
  inside the user manager orders its VMs `Before=` its own unit, so a shutdown stops them only after
  the server could hibernate them; the broker can't order a sandboxed server's VMs that way, so they
  boot cold after a logout. A server stopping ends its VMs with a stop job that ignores
  ordering (`ignore-dependencies`), not `KillUnit`: Firecracker has no SIGTERM handler. No user manager (a headless server without lingering) means no VM threads, at
  any level. VMs are outside the agent slice; their machine config bounds their memory.
- **What a server learns about its host, it learns in a unit.** The gateway's fence
  ([05_remote.md](./05_remote.md)) maps only the user's uid, so in it root's files and a VM's sockets both read as
  uid 65534, setuid `newuidmap` fails, and `setfacl` can't name a VM's uid. Never accept 65534 as
  root or as a VM. The root launcher's owner and mode, with every folder above it, the launcher's
  `probe`, and the ACL grants run through `HostCommand`
  ([`hostCommand.ts`](../../packages/vm-firecracker/src/hostCommand.ts)): fixed absolute programs in
  a transient unit, where VMs start too. An installed root launcher says the host is meant to isolate, so while
  it doesn't match the server or can't be checked, VMs run contained only if the user turned
  `vmRequireIsolation` off themselves (unset isn't off). A check that gives no answer, unreadable
  output included, is not a "no": where root's launcher might have isolated, even that doesn't
  allow contained.
- **Units get host paths.** Either unit opens the files the server names (T3 home, images, thread
  directory) in the host's mount namespace. A sandboxed server's home is under the app's
  `$XDG_DATA_HOME`, which Flatpak mounts at its host path, so slot paths are the same inside and
  out. Keep it there: a `--persist` folder or any path that differs outside breaks every slot the
  broker opens, and the Unix socket length limit leaves little room to grow it.
- **The Flatpak's VM broker is a trust boundary.** A sandboxed server can't start a user unit
  (`StartTransientUnit` takes any `ExecStart`) or name a VM's uid in an ACL (Flatpak maps only the
  user), so `f10-vm-launch broker` ([`broker.rs`](../../nix/f10-vm-launch/src/broker.rs)), a
  socket-activated user service, does both for it. Write every operation against a compromised
  caller: it accepts `f10-vm-*` unit names and slot numbers, resolved under the VM folder fixed in
  its own unit at install, never a path, `ExecStart`, argv, uid or ACL target. The slot folder is
  sandbox-writable and `setfacl` follows links, so it opens slot files beneath the slot with
  `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_XDEV` and changes ACLs on the descriptor.
  Nothing it runs may be writable by the sandbox: it runs only the launcher, bwrap and Firecracker
  in the Flatpak's deploy folder (`/app/libexec/f10-vm` inside, `<deploy>/files/libexec/f10-vm` on
  the host) or root's launcher, never the image folder's copies, which the sandboxed server writes.
  Only the broker service starts through the branch's `active` link; the VM units it starts run
  from the resolved commit folder. It reports one protocol number and
  keeps no compatibility list; the server keeps the ones it accepts
  (`COMPATIBLE_BROKER_PROTOCOLS` in [`launcher.ts`](../../packages/vm-firecracker/src/launcher.ts)),
  and without a broker it can use reports `flatpak-sandbox` with the broker's problem. Inside the
  sandbox, `SO_PEERCRED` reads pid 0 and uid 65534: never use it as identity there. Its socket
  stays in its own folder, `%t/app/<app id>/f10-vm-broker/` on the host, which the sandbox sees as
  `/run/flatpak/app/<app id>/f10-vm-broker/`. On kernels with Landlock ABI 9 or later, the
  gateway's Flatpak fence lets Node connect there and nowhere else in the app's runtime folder,
  which holds Electron's single-instance socket. Below ABI 9 the kernel doesn't restrict connect;
  that gap is accepted until ABI 9 is required. On every kernel, Node can't bind, unlink or rename
  anything in that folder, so it can't stand in for the broker. The gateway and the server's broker
  client both name it by `/run/flatpak/app/<id>`, never the `$XDG_RUNTIME_DIR/app` symlink: Node's
  `XDG_RUNTIME_DIR` is a folder of its own inside the sandbox's, so that it can't replace the links
  the window goes through.
- **`vmRequireIsolation` refuses `contained`.** The server turns it on the first time it sees the
  host can run VMs isolated (a few checks at start, then whenever a client asks), and only the user turns it off, behind a confirmation. While it's on, a
  start on a host that can't isolate fails with the fix. A disk never moves to a weaker level,
  whatever the setting: a thread whose disk is isolated refuses to start contained.
- **Two channels, both vsock.** The host reaches the guest agent
  ([`native/vm-agent`](../../native/vm-agent), vsock port 1024) to run commands, terminals and file
  copies, one connection per process. The agent runs as guest root to start processes as `agent`,
  so it refuses every peer but the host (CID 2); a guest process must never reach it. The guest reaches the host only through the proxy socket
  (`<vsock uds>_3128`). Firecracker turns a guest connect to _any_ host port into a connect to
  `<vsock uds>_<port>`, so listening on another such socket opens a new route for every guest.
- **Editor access rides the agent channel.** Open VM in Zed ([`VmEditorAccess.ts`](../../apps/server/src/vm/VmEditorAccess.ts))
  listens on a loopback address per thread and runs `sshd -i` in the guest per connection
  through the guest agent, so it adds no vsock port. The guest's host key and authorized keys
  are the agent's to rewrite: SSH there authenticates the user to the guest, never the guest to
  the user, and the routing to the right VM is the server's. Its `sshd` runs as the guest user,
  which rules out password logins and needs a root-owned `AuthorizedKeysCommand`: `/bin/sh`
  carries a script that reports every offered key on stderr, which is how a failed sign-in
  learns the full keys the user then confirms (sshd itself logs only fingerprints).
- **What comes out of the guest is untrusted input.** That covers the transcript mirror pulled
  into `<T3 home>/vm/mirrors/<VM>`, pushed objects and refs, and tool output. `pull` keeps only
  regular files and directories and refuses absolute or `..` names; host code that reads the
  mirror must still parse it as untrusted. Codex's history there is only kept to give it back to the
  same VM ([`VmHistory`](../../apps/server/src/vm/VmHistory.ts)): the host reads none of it, and its
  SQLite files are never copied, since Codex makes them again from the rest. An ACP agent's sessions aren't
  copied: where they are is the agent's own. After Delete VM its thread goes on in a new session that is told what was said.
- **A guest's history replaces the mirror only once the mirror is back in it.** A restore that was
  cut off leaves the shorter history in the guest, and the next pull would then lose the rest for
  good. So a file in the mirror says that the disk has all of it: written after the restore's
  `sync`, removed before a new disk is made. Without it nothing is pulled, and the next start
  merges the mirror in again. The folder in the guest is no such sign, since an agent makes it too.
  Only what the guest lacks is copied: a whole second copy may not fit on a disk that has all of it.
  When a restore fails, only agents wait. Terminals and the editor open, since that is where the
  user can make room, and without that file nothing they do there reaches the mirror.
- **An agent's own ids are claims too.** Most record ids are made from the agent's ids for its
  threads, turns and items, and storing under an id that exists replaces that record, whoever's it
  is. So a VM session's events pass
  [`VmOwnRecords`](../../apps/server/src/vm/VmOwnRecords.ts), whatever the provider, which drops
  those that name a record or thread of another session. A new kind of event must be sorted there,
  or the type check fails. A check that can't be made ends the session with its cause: to drop the
  event could lose an honest turn's end, and to pass it on would skip the check.
- **Host calls of an agent must not load a project's config.** A guest's push reaches the project
  folder with the user's next pull, and an agent's project settings run commands and choose where the user's token goes.
  Claude loads only `user` settings there (`CLAUDE_HOST_SETTING_SOURCES`), text generation starts
  outside the project, and the composer reads a project's Claude and Codex skills and Claude's commands as text.
  Everything the host runs of Codex runs in a folder of the server's own
  ([`CodexVmHost.ts`](../../apps/server/src/provider/Drivers/CodexVmHost.ts)), whatever folder upstream asks for.
- **Text the host has an agent write gives it no tools.** Its prompt holds a diff or messages a guest could have
  written, and a read-only sandbox still reads every file of the user and searches the web. Codex has
  no switch for that, only one per tool, and some models bring tools of their own. `vm:prove:codex` checks what the
  model is offered: when a new pin adds a tool, decide there whether it is harmless.
  Listing OpenCode's and Pi's workspace commands still starts them in the project.
- **VM units are stopped by recorded ownership only.** The record in each thread directory names
  the VM's unit and the server that owns it. At startup the runtime lists `f10-vm-*` units on the
  user manager and stops only those whose record's server is gone; a unit no record names belongs
  to another T3 home and stays. Servers that share a T3 home share `vm/threads` and `vm/slots`
  (VM ids include the state directory's hash); `ensure` refuses a VM another live server runs.

## Threads of one VM

A VM is named for the thread it was made for. Other threads can work in it: their `vmId` names it,
absent for a VM of their own (`threadVmId`), as does a native subagent's. Only the server sets it.
`VmId` is a brand of its own, so code that takes one says whether it acts on the VM or for a thread.

- **One VM is one trust domain.** Its threads can read and change each other's files, processes and
  transcripts there, so nothing on the host may tell them apart to protect one from another. What is
  granted is granted to the VM: access, repository, provider instance, push rights. That is why its
  threads share a project and an instance.
- **[`VmMembers`](../../apps/server/src/vm/VmMembers.ts) says who works in a VM.** It reads the
  projection each time, and everything that acts on a VM for a thread asks it. Native subagents are
  never counted: they live in their parent's session and end with it. Those from before they named
  their VM have no `vmId`, and their lineage leads to it, so ask `vmIdOf` where a subagent can come.
- **The VM lives until its last thread is deleted.** Deleting a thread queues the cleanup, which
  looks for others after the deletion is recorded, so of threads deleted at once the last one finds
  none. Archiving stops the VM only when all its threads are archived. Stop VM and Delete VM refuse
  while any of them has a run, under all their locks, and Force stop ends every thread's turn, since
  nothing says which process belongs to whom. A thread joins only while another works there, with
  deletions held off, so a VM without threads never gets one again.
- **The VM's record outlives its thread.** Access, and the choice of MCP servers, stay with the
  thread the VM is named for, also once that is deleted, so the others neither lose what was
  narrowed nor need a copy. That is the one thing a deleted thread's record still takes changes for.
- **What a request counts as is a claim.** The guest names the thread as the user of its proxy URL
  (`vmGuestProxyEnv`), which every client in it passes on. The server looks it up among the VM's
  threads: one that names none of them is refused, and none at all counts as the VM's first. Any
  process there can claim any of them, so use it only to say who a push, a tool call, a notice or
  usage belongs to, never to allow something.
- **Threads in one folder share a branch.** None of them can change it, their diffs mix, and a rewind
  that restores files is refused while another thread is there. Rules like these go by the folder
  (`vmThreadFolder`), not by the VM: a thread with a worktree of its own has a branch of its own.
- **A worktree is made by the first turn or terminal that needs it**
  ([`VmThreadWorkspace`](../../apps/server/src/vm/VmThreadWorkspace.ts)), not when its thread is
  created. After Delete VM the same step makes it again, from the branch as last pushed or the
  recorded start. The start is therefore a commit the remote has, even where the worktree begins at a
  newer commit that exists only in the VM. The host never names a guest folder to a client: clients
  send the thread, and the server looks the folder up.
- **Deleting a thread never deletes work in its worktree.** The worktree goes only when it has
  nothing uncommitted, and its branch always stays: the VM's disk may hold the only copy.

### Delegation from a VM

- **The caller says only which kind of place the child gets**: its folder, a worktree beside it, or a
  new VM. It names neither a VM nor access, provider instance, mode or start commit, so there is
  nothing to check a claim against. The child gets modes no broader than its parent's.
- **A new VM starts from its parent's trust, and trust doesn't flow back.** It gets the parent's files
  and access, so keeping files from it would protect nothing. The caller's VM reaches the child
  through the task it owns, and the child has no such handle on its parent. What comes back, files
  included, is untrusted to the parent, like any tool result, so nothing puts it in the parent's
  folder but the parent.
- **Files go with the task, each follow-up and the result**
  ([`VmTaskFiles`](../../apps/server/src/vm/VmTaskFiles.ts)), uncommitted ones included and ignored ones
  not. The server asks the sender's guest for a `-o local-only` push under a one-use name, so this
  gives VMs no new right to push. It takes the commit from its own ref, never from what the guest
  prints, and serves it to the receiver's VM alone. The receiver fetches it, since a message that
  changed files could overwrite its work.
- **A child starts on the parent's commit with the rest uncommitted**, the way a thread starts on the
  user's local changes. A task whose files can't be taken is refused: an older state would look like
  the current one. The start refs are written before the child exists and dropped if it never does;
  only a server that dies in between leaves them behind.
- **A result waits for its files, not without end.** A child with a VM of its own counts as working until
  they are out, or its parent would be woken before it can fetch them. When they can't be taken, the
  result arrives without them and says so. Tasks in the parent's VM send none: they are there already.
- **Its access is a copy of the parent VM's record**, like that of a thread an agent makes, without
  the threads handed over to that VM (`vmAccessForNewVm`): the user gave them to one VM, and the
  parent can put what matters in the task.
- **What a VM loses, every VM below it loses, at that moment.** `vmAccessLostWith` compares the VM's
  access before and after and turns off, in the records below, what it lost and they still have.
  Nothing is given: a wider parent widens no child. Don't resolve a child against its parent live
  instead. The user can give a child more than its parent has, and that choice would do nothing
  while the menu shows it as on; a widened parent would widen its children too; and one VM's record
  would decide for another that outlives it. So a child's own record always says what it has.
- **A user's change is one commit with the changes below it.** The orchestrator makes both under the
  deletion lock, which tasks also start under, so none starts with the access from before. The chain
  goes through deleted threads (`vmRecordsBelow`).
- **A change of settings is caught up with** ([`VmTaskAccess`](../../apps/server/src/vm/VmTaskAccess.ts)).
  The VMs below follow the settings themselves, but a choice they copied can outlast what their
  parent has: it had the choice too, and dropped it since. The settings file can change while no
  server runs, so what it last gave is stored, without secrets, and replaced only once the VMs below
  are done. A server that dies before that does it again. A file that can't be read took nothing: its
  defaults would, and the choices would be gone once it is repaired. Clients change access
  through `VmTaskAccess.changing`, tool switches included, or a user's change and one of the settings
  could each leave a loss to the other.
- **Nothing refuses or holds up a loss.** The limit on entries is for what a user adds
  (`addsTooManyVmEntries`), never for a stored record, and a VM below that fails keeps no other from
  losing its access.
- **The limits are the server's** ([`VmDelegation`](../../apps/server/src/vm/VmDelegation.ts)). Any
  guest process can call the tools during a run, so what the model is told limits nothing. Running
  tasks and starts are counted for the whole tree of VMs (`vmTreeOf`): the first one, those made for
  its tasks, and so on, whichever member a caller claims to be. A limit per VM would grow with every VM
  an agent starts. The tree goes by the lineage of the VMs' records, which only the server writes,
  and deleted threads still link it. A start
  is every run an agent causes: a follow-up, a queued message and an attempt that fails count too.
  Only a steer into a running turn starts nothing, and only the orchestrator knows at the moment it
  dispatches whether a message is one. So a message without a place goes out as `SteerOnly`, which it
  refuses to make a turn of, and it asks again when a steer it accepted misses its turn. What a counted
  run causes isn't counted: the parent's wake for a result, a question or a lost steer.
- **What the user raises is kept apart** ([`VmTaskRaises`](../../apps/server/src/vm/VmTaskRaises.ts)),
  by the tree's first VM. In the settings it would outlive the tree, and in the access record it would
  be copied to children and replayed from events. Both limits are read only through
  `vmTaskLimitsNow`: a check that reads the settings itself would refuse what the user allowed, or
  miss that they ended it. "No limit" is a word in the database and on the wire, since JSON turns
  `Infinity` into `null`, which reads like "not raised".
- **VMs have places of their own.** Tasks with a VM and tasks that share one use up different things,
  so neither takes the other's place. A finished task gives its place back at once, though its VM is up
  until it hibernates: its parent is woken once, by the result, and has nothing to wait for after
  that. So VMs that are up have a second cap, twice the setting, and VMs kept on disk a third, five
  times it.
- **Depth is guidance within a VM.** It goes by the caller's claim, and a process can claim to be the
  VM's first thread. Between VMs it holds, since that thread is itself a task.
- **The guest's repository is never listed on the host.** Its refs are the guest's to name, in any
  number and length, so the host asks the guest about the one name it wants, with a bounded answer.
- **Running tasks go by the VM's memory** unless a setting says otherwise: all its agents, builds and
  tests share it. An idle Claude is small; what it runs is not.
- **A caller reaches only its own tasks.** Anything else in `t3_thread_send`, `t3_pending_request`,
  `task_status` and `task_cancel` gets the answer a thread that doesn't exist gets. A parent answers its
  task's questions, never its permission requests: those are the user's. A process that claims another
  member can reach that member's tasks, which one trust domain allows.
- **A deleted child's worktree goes only if a branch, tag or remote has its work.** `git worktree
  remove` refuses for uncommitted files alone, and drops a detached HEAD's commits and an unfinished
  rebase without a word. What is kept is said in the parent's thread: nobody else would find it.
- **Who shares a VM is on its `VmState`.** Clients list no idle subagents, so they can't tell. Nor can
  they say whether a thread's tasks have VMs, which go with it: the delete note names both always.
- **Tools that differ for a VM caller have a form of their own** (`VmOrchestratorToolkit`), listed
  under the same name. A schema with fields that are refused in a VM costs a turn each time a model
  tries one. The caller's text (`T3_CODE_VM_ORCHESTRATION_INSTRUCTIONS`) names only tools it can call.

## Login VMs

An agent whose sign-in the proxy can't keep on the host needs it in the guest, where the thread's code could read it. So
such an agent runs in a VM of its own, one for each provider instance, and works in the thread's VM through T3 Code's tools
([`VmWorkTools.ts`](../../apps/server/src/vm/VmWorkTools.ts)). Which agents do is one map,
[`VmLoginRecipes`](../../apps/server/src/vm/VmLoginAgents.ts), which an instance fills from its settings as it is made: OpenCode from the
registry so far. Every other ACP agent is refused. It must not run in the thread's VM instead, where a sign-in would be lost, and nothing a
user writes in the settings may choose a program.

- **Nothing of a project runs there.** The protection is that the agent's own tools are off, so nothing a model writes is
  executed beside the sign-in. Turning them off is the recipe's job. One that touches neither files nor programs, as a question to the
  user, can stay on, named exactly and never by a pattern. T3 Code ending an agent that reports a tool of its own is
  an alarm: the tool may have run, and an agent that means harm doesn't report it. Models also ask for tools that don't exist.
  Where an agent's answer to those is known (`neverRan`), such a call waits for it instead of raising the alarm at once.
- **OpenCode's rules are where nothing beats them.** It reads `/etc/opencode` as an administrator's config, above an account's, the
  environment's, a home's and a project's, so its process gets an `/etc` of its own with the read-only drive there
  ([`AcpVmOpenCode.ts`](../../apps/server/src/orchestration-v2/Adapters/AcpVmOpenCode.ts)). Settings are merged, not replaced: the default agent and
  the rules of each agent that can be picked are set there too, or another file could give one of them more. OpenCode's plugins that let a
  file add a command or a local MCP server are off, since both can run a program beside the sign-in. **Two ways stay open to whoever writes
  such a file:** a provider's `package`, which is code, and an `identities` command. Nothing in our VM writes one, but a sign-in can bring
  settings of its own: OpenCode's Console brings providers with packages, a `https://` origin a whole file.
- **It is offered only accounts that bring no code.** OpenCode's list is longer than
  [ours](../../apps/server/src/orchestration-v2/Adapters/AcpVmOpenCodeSignIn.ts). Left out are an OpenCode account and **also an OpenCode Zen API key**:
  with either, it takes a config from opencode.ai that can name packages and MCP servers, and the proxy can't tell that address from the
  models', as it sees only host names. The free models ask for none as long as there is no such credential. A server of the user's own is left out
  for the same reason. What is offered also decides which hosts the VM reaches.
- **A sign-in is OpenCode's own command at a terminal,** one fixed command for each method and never a shell, since the user's keys go straight
  to it. Its output can hold a code or a pasted key, so nothing of it goes to a log, an error or the disk. Cancelling it, a client that stays
  away and a VM that dies each end it. OpenCode can have saved it by then, so T3 Code writes down that it doesn't know before the terminal opens, looks
  again however it ends, and lets the user sign out as long as it can't tell. A sign-in that is hidden is one that nobody can delete.
- **Signing out deletes the VM.** OpenCode's own sign-out leaves the token readable in its database file. So it is for all accounts of the
  instance, and its threads go on with their history told again. It ends nothing at the vendor.
- **T3 Code keeps what the VM said last,** so that showing an instance starts none: what it is signed in to and its models, next to the VMs and
  without a secret. It asks again after a sign-in, when the user refreshes, and for free models once as they are switched on and after a sign-out, but never
  because the server starts or an agent asks for the providers. What it kept counts only while the VM's disk is there, and is dropped when read without one. A look that
  began before a sign-out or a removal is ended by it, as it would save the old answer or make the VM anew.
- **No agent works on after its turn.** An agent's typed command can end its turn at once and go on, where T3 Code sees no tool call and
  Stop does nothing. So the wire refuses those that the recipe doesn't name (`commands`).
- **A background command belongs to the thread, not to the agent.** It runs in the thread's VM, so it holds that one awake and not the
  login VM, and its end wakes the thread the way upstream's background work does
  ([`VmBackgroundCommands.ts`](../../apps/server/src/vm/VmBackgroundCommands.ts)). The server's memory is all that knows of it, so
  whatever ends the command or the VM must also take it off the thread's list. Only a stopping server leaves it there: upstream reads
  that list at the next start, and tells the agent what the restart ended.
- **The project's instructions are text from its VM,** marked as the project's. The agent's own search for such files is off: it would look in
  the wrong VM.
- **The VM doesn't say which thread is asking.** Its threads share it, so each process has a token, which the proxy takes
  only from that login VM and only while the process runs. Processes in the VM have the same user, so one that is taken over can
  use the tokens of the others: the VM separates a sign-in from the threads' code, not the threads' agents from each other.
- **The token stays in the guest.** The wire adds it after everything that logs, and removes it from what the agent says.
  The agent's stderr is dropped, since the host would log it.
- **It never hibernates.** A sign-in renewed after a snapshot would be undone by restoring it, and most can be renewed once.
  For the same reason the VM writes to its disk every second: a database there calls a sign-in saved long before it is.
  And an agent isn't ended while it renews one (`renewing` in its recipe), since the old sign-in can be used up by then.
- **Its memory is shared by all threads of the instance,** each with a process of its own, which ends when its thread rests, and the computer's memory limits it, up to
  64 GiB (with `vm.overcommit_memory=2` it may not start). It gives
  back what its agents free, through a balloon device. A VM that hibernates must not get one without a look at its snapshots. Folders in memory
  need a size of their own, since Linux would allow them half of the computer's memory.
- **It outlives threads.** A deleted thread's VM takes its history with it, but the agent's is here, so the agent is asked to
  delete it. The disk goes when the user removes the instance, and only then: one that is missing from the settings can
  also be one whose entry didn't load. So nothing is deleted for being missing. A removal is written down before the settings
  are saved ([`loginRemovals.ts`](../../packages/vm-firecracker/src/loginRemovals.ts)), since nothing else would know of it after a
  server's end. And only an instance in the settings gets a login VM, which is checked under the lock that the deletion takes:
  work that waited would otherwise make the VM again.
- **It isn't a thread.** Clients choose thread ids, so the runtime refuses a login VM's id everywhere but in `loginVm`. A
  new method that takes a `VmId` must too.
- **Its paths mean nothing to a user.** The agent's tool calls are rebuilt from their arguments with the paths of the thread's
  VM ([`AcpVmLoginTools.ts`](../../apps/server/src/orchestration-v2/Adapters/AcpVmLoginTools.ts)).

## Isolated VMs

An isolated VM's Firecracker runs as a subordinate uid and gid of the user's, one per slot, with no
groups, capabilities or other ids mapped, so an escape reaches neither the user's files nor
another VM's. It needs no root setup on Fedora: `newuidmap`/`newgidmap` grant the user's own
`/etc/subuid` and `/etc/subgid` lines.

- **Ids from the top of the range.** Slot `n` runs as `start + count - 1 - n` of each range, which
  the launcher computes the same way from `--slot`. That doesn't keep them apart from rootless
  Podman, which by default maps the whole range (container uid `k` is `start + k - 1`), so with
  65,536 ids container uid 65534, `nobody`, is slot 2's VM uid. Such a container process shares
  the uid and nothing else: it reaches a slot's files only where the container binds in a host path
  leading to them, and the VM's process only from the host's PID namespace (`--pid=host`). Slots stop at half the smaller range; a VM holding a slot the range no
  longer allows refuses to start. Fewer than 65,536 ids means `contained`, with a `usermod` command
  for a free range as the fix.
- **The launcher stages the slot as the namespace's root, the user.** bwrap's `--bind-fd`
  re-resolves `/proc/self/fd/N` after the uid switch, so it can't hide the path; binds are made
  before the uid drops. The VM's uid never resolves a path under `$HOME`, so nothing goes on the
  home's ACL.
- **Files stay the user's; the VM gets ACL entries only while it runs**
  ([`vmAccess.ts`](../../packages/vm-firecracker/src/vmAccess.ts)). Nothing is chowned (store inodes
  are hard-linked into every slot), and the server reads, moves and deletes everything as the user.
  Before the unit starts, the server adds entries for the slot's uid: traverse on the slot
  directory and `hibernation/`, read-write on the disk and the logs and snapshot files it
  pre-creates, and `run/`. Every stop and failed launch strips them, and so does a later server
  reaping a dead one's VMs: the record is written before any grant, and only records say which slot
  is whose. A grant is never left for a stopped VM, even through a hard link. The record and
  snapshot inputs get no entry: the VM can't rewrite them. Layers, setup images and boot files are
  `0444`, readable only through the slot directory, which is the gate; never grant on a hard-linked
  store file, whose ACL every slot linking it shares. A setup build VM takes a slot of its own and
  gets its writable output too, revoked before the image moves to the store. Anything new the VM
  must use needs an entry here and in the broker's copy
  ([`slot_acl.rs`](../../nix/f10-vm-launch/src/slot_acl.rs), held to `vmAccess.ts` by a shared
  fixture), which sets them for a sandboxed server because the sandbox can't name the VM's uid,
  or it fails only isolated. `setfacl -P` still follows links on Ubuntu 26.04 (acl 2.3.2), so before
  a grant the server checks with `lstat` that each is the user's own folder or file, with one hard link. Revoking leaves `group::---` and
  `mask::---`, so the group bits never open the folder to the user's group.
- **`run/` closes before the guest runs.** Firecracker binds its sockets there as the VM's uid, and
  the server connects to them as the user. A VM that could still write `run/` could swap
  `api.sock` for a link to one of the user's sockets and have the server talk to it. Once both
  sockets are bound, and before the guest runs (before `startGuest`, or between `loadSnapshot` and
  the resume), the server takes away the VM's write access, then checks with `stat` that each is a socket the
  VM's uid owns (`restrictRun`), so what it checked can't be swapped. The unit's `UMask=0007` and `run/`'s default ACL give the
  user access to those sockets; the server's proxy socket is `0770` so the VM's inherited entry
  applies.
- **`run/` starts empty every time.** Under Landlock, Firecracker can't unlink a stale socket, so the
  launcher removes everything in it but folders before Firecracker starts (and makes
  `hibernation/`).
- **Slots are the T3 home's, their map the user's** ([`vmSlots.ts`](../../packages/vm-firecracker/src/vmSlots.ts)).
  Slots live in `vm/slots`, so isolated VMs link the home's own images, drives and layers. The map
  is in `$XDG_STATE_HOME/f10-vm/isolated-slots` because the subordinate ids are the user's: every T3
  home (a `vm:prove` home beside the app's, a sandboxed Flatpak's) takes slots from it, so no two
  VMs share a uid. Each entry names its home's slots folder, and an entry whose slot directory is
  gone (its thread deleted, or its whole T3 home) and whose unit isn't loaded is free to take. A
  slot is a thread's for life, so its uid stays the same across restarts and hibernation and its
  snapshot stays readable by it. Only the launcher writes the map (`f10-vm-launch slot`,
  [`slots.rs`](../../nix/f10-vm-launch/src/slots.rs)): host servers run the image folder's copy,
  never root's, which may predate `slot`; the Flatpak's broker runs the same code, because the
  sandbox can't see the map, and starts only the slot the map gives that VM. Changes go by rename
  under `flock` on `slots.lock`, which servers from before the launcher's map also take.

## Layout

A VM root, `<T3 home>/vm`, holds the thread directories, `threads/<thread>` contained and
`slots/<slot>` isolated, and the stores their boot files are hard-linked from. Mirrors and the
proxy CA are there too. Firecracker sees the thread directory as `work` in its working directory:
bound there in the isolated jail, and contained a `work -> .` link the launcher makes in the thread
directory itself. Every path it is given (`VM_WORK` in
[`vmLayout.ts`](../../packages/vm-firecracker/src/vmLayout.ts)) is relative and starts there, so
both levels share one launch path, and snapshots record the same paths in each.

A disk only moves up a level, on its next start: contained to isolated is a rename into the slot
(`moveIntoSlot`), on one file system, keeping the inodes and mtimes a snapshot's inputs record, so a
hibernated VM still restores.

## Wire shape

A VM launch is the existing `worktree` workspace strategy plus `isolation: "vm"` for a new branch, or
`root` plus it for a branch that exists (`isVmWorkspaceStrategy`), and a VM thread carries
`isolation?: "vm"` on its app thread and shell. A `root` VM launch works on the
branch it names, or the remote's default one, as the remote has it: never the project folder's branch
or files, unless the user chose that ([below](#guest-proxy)). It is refused when the remote lacks the branch, and never creates, renames, or deletes it.
Never add a `vm` member to `workspaceStrategy`, `workspacePreparation`, `ThreadEnvMode`, or any
other existing union. Older clients skip unknown event and turn-item types and ignore unknown
struct keys, but fail on a known event whose payload holds an unknown union member. A
client that knows nothing of VM threads still asks for a plain `root` or `worktree` launch, which
the server runs in a VM, so it must keep decoding VM threads and their runs. New event types and new
optional fields are fine.

`isolation` is set by the server when a launch creates or claims an empty thread, and never
changes. `withCreationProvenance` strips it from client `thread.create` and
`thread.metadata.update` commands. A VM thread's branch decides what its VM starts from and which
pull request is its own, so it changes only through the launch's own updates, which carry `isolation`; any other branch change is
refused. A VM thread with a branch counts as prepared, so a launch into an empty thread replaces its old
branch at once: with the chosen branch, or with none until its new one is made. Otherwise a retry after
a failed launch would work on the old one.

## Fail closed

- **A VM thread has no host checkout, and null means "project root".** Its `worktreePath` is
  null, which most server and client code reads as "use the project root". Any host feature that
  reaches a thread's folder must check `isolation` first and refuse; otherwise it acts on the
  user's host checkout, the data the VM keeps out. Clients resolve a thread's host folder with
  `threadHostCheckout` (client-runtime). `refuseInVmThread` in the orchestrator is the
  pattern, and host Git actions, previews, asset URLs, devices, handoff and fork follow it. When
  the thread can't be read, treat it as a VM thread.
- **A VM thread's checkpoints live in its guest.** Capture, diff, and restore run Git in
  `/workspace` through the VM handle
  ([`VmCheckpointStore`](../../apps/server/src/vm/VmCheckpointStore.ts)). Callers pass
  `vmCheckpointScope`, whose folder is a per-thread key no host path matches, so a VM scope can
  never reach the host checkout and threads don't share checkpoint locks. What a turn's pull brought
  in is found by the host's code asking the guest's Git
  ([`authoredPaths`](../../apps/server/src/vcs/authoredPaths.ts)), so a guest can hide its own files
  from the summary, as it can from the diff. Reads never create a
  disk; **Delete VM** takes the snapshots with it and marks its threads' checkpoints missing
  (`checkpoint.discard`), so a rewind past it keeps only the conversation.
- **A VM thread's files are read in its guest.** Clients pass `vmWorkspaceCwd(threadId)` as the
  file RPCs' `cwd`, a key no host path matches, and `ws.ts` routes it to
  [`VmWorkspaceFiles`](../../apps/server/src/vm/VmWorkspaceFiles.ts) instead of the host's
  services. It refuses a thread that isn't, or can't be read as, a VM thread, checks the client's
  path on the host, and runs one command in the guest per request (two for a regex search), with
  the path as an argument, never script text. Writes are refused. Like a checkpoint diff, it wakes
  a hibernated VM, but it refuses a stopped one rather than boot it for a restored Files tab, and
  never makes a disk. A name search reuses the guest's file list for a few seconds, since no
  watcher sees into the guest. Client code that turns a file panel's `cwd` into a host path (open
  in, download, previews by path, markdown images) must check `vmWorkspaceThreadId` first; a
  thread whose VM is chosen but not started has no guest and gets no files at all. Images, PDFs and
  media are the one thing that isn't an RPC: a `vm-workspace-file` asset names the thread and the guest
  path, never a host path, and [`vmFileResponse`](../../apps/server/src/assets/vmFileResponse.ts) takes
  the type from the name's allowlist, so a guest can't choose it; HTML and SVG aren't on it. Every
  chunk is its own guest command, checked against the version the URL was signed for. One long
  command would hold the VM's lease for as long as a paused video stays open, and nothing in the
  guest keeps a file the same between two reads. For the same reason clients don't renew these URLs on
  a timer: renewing one asks the guest, which wakes it. A reconnect does ask again, for the open file
  like for the file list and an open text file, and so can wake a hibernated VM once. A response ends
  when its URL expires: every player already offers a retry, which asks for a new URL. Clients don't offer
  files until a new VM has the thread's branch (`VmState.checkingOut`): before that its folder holds the
  project layer's checkout, another commit. The title can boot the VM first, so what runs before the
  checkout uses `VmThreadWorkspace.boot`, not the runtime.
- **Looking never starts a VM.** What only reads calls `ensure` with `needs`, which is decided under
  the VM's lock. Reading the state first isn't enough: `ensure` waits for a stop or a delete to
  finish and would then boot the VM again, with a new disk after a delete. Files use `"memory"`
  (running or hibernated), and a hibernated VM that can't resume then counts as stopped. Turn diffs
  use `"disk"`: they may boot a stopped VM, but not one that is gone.
- **A path a guest chose never reaches a host API.** Links, images and terminal output name guest
  files, and the host can have another file at the same path. Each client has one check for whose
  files a chat's paths name, web's `useHostFiles` and mobile's `useThreadLinkRoot`, and a thread it
  can't read counts as a VM thread. On web the shared hooks (metadata, asset URLs, editor,
  download, native drag) apply it themselves, so a new chip gets it from them. The clients must do
  this: the server refuses `media-file` and `workspace-file` assets for a VM thread, but metadata,
  editor and `draft-workspace-file` requests carry a path and no thread it could check.
- **VM support is a provider capability.** Launch (`ThreadLaunchService.resolveWorkspaceIsolation`)
  and every runtime policy resolve check the instance snapshot's `supportsVmIsolation`, never the
  driver; a run whose provider lacks it fails visibly. Which drivers are built to declare it is one list,
  `VM_DRIVERS` in [`vm.ts`](../../packages/contracts/src/vm.ts), which the registry and every client read. Right after the server starts, a snapshot
  is a placeholder until its first check (a probe): command decisions let it through, and the
  launch and the turn start wait for the check (`awaitProviderCheck`), so no decision does I/O. An adapter that declares it must branch on
  `runtimePolicy.isolation === "vm"` and then spawn only through the VM handle, pass an allowlisted
  environment (never the instance's), hand the guest nothing that names or comes from the host
  (paths, launch arguments, settings files) except the user config below, read guest state only
  from the mirror, and skip host process tracking. The Claude
  adapter's [`ClaudeVm.ts`](../../apps/server/src/orchestration-v2/Adapters/ClaudeVm.ts) is the
  reference, and [`CodexVm.ts`](../../apps/server/src/orchestration-v2/Adapters/CodexVm.ts) shows the other way: upstream's
  adapter stays as it is, and what it asks of its app-server is rebuilt from an allowlist, so a
  method or config key upstream adds stays out of the guest until someone adds it there. Its app-server serves one
  thread, not an instance's, because two threads can be in different VMs. [`AcpVm.ts`](../../apps/server/src/orchestration-v2/Adapters/AcpVm.ts)
  does the same for ACP agents one layer lower, at the agent's process: upstream's client offers the host's files and
  terminals and starts servers for it, so [`AcpVmWire.ts`](../../apps/server/src/orchestration-v2/Adapters/AcpVmWire.ts)
  rebuilds each message whichever part of the client made it, and passes on from the agent only updates and
  questions for the user. There the agent's ids of sessions and tool calls also get the thread's and the agent run's in front: upstream makes record ids
  from them and takes them for unique in a provider instance, but agents in two guests, or in a thread's old and new one after
  Delete VM, can both count from one. Upstream's driver also starts agents to probe, sign in, install and write texts, so it gets a
  process spawner that refuses. Claude's session shadows the adapter's readers of the host's Claude config with VM
  stand-ins in one typed destructure (`hostClaudeReads`); a new host read in the session must
  join it, since nothing else keeps it from a VM thread. One host read stays outside on purpose: bypass availability (a host ban on bypass still downgrades a VM thread's bypass request, and the downgrade respects a host auto ban). An instance whose credential the proxy can't serve (custom endpoint, Bedrock,
  Vertex, a key helper) must not declare it, and the guest's placeholder and the proxy's
  credential come from one decision (`claudeVmCredentialSource`), or the API rejects the turn.
- **A VM keeps its agent.** Its drive, its transcripts and its proxy routes are one agent's, so a thread whose VM
  exists can change to another instance of the same driver but not to another driver, and neither can
  a thread that shares the VM. The server refuses it at the command; clients say why before.
- **An access mode a provider can't have in a VM is refused, never widened.** Codex has only Full access there: the VM
  is its sandbox, and its approvals would ask for a sandbox that isn't there. A thread, scheduled task or MCP call in
  another mode fails with the reason, since the user chose less than it would get. A scheduled task's form is the
  exception: choosing the agent there chooses its access, which the form says before the save. The task keeps the
  access it had (`chosenRuntimeMode`), so that going back to the first agent isn't a way to Full access.
- **A VM thread's generated text runs in its guest.** Its titles and branch names run `claude -p`
  or `codex exec` in its VM with the thread's own model (`vmThread` on the input; `vmTextGeneration` on the
  instance), never the text-generation setting's provider, a fallback, or the host. An instance
  without `vmTextGeneration` gets none: keep it that way rather than fall back to the host. A
  regenerated title never makes a disk.
- **The user's config crosses only as a read-only copy of three things, and only while
  `syncUserConfig` is on** ([`claudeUserConfig.ts`](../../packages/vm-firecracker/src/claudeUserConfig.ts)):
  the instance's config folder's `CLAUDE.md`, `skills/`, and the folders of plugins installed
  for the user that its `enabledPlugins` turns on. The guest reads these anyway as the user's
  instructions; `settings.json` never crosses, since its hooks run commands, its permissions
  widen what the agent may do, and its env values hold secrets. Of it, the host reads only
  `enabledPlugins`, to pick plugin folders, and hands the guest none of it: the guest's Claude
  loads each as a plugin folder (the guest command's shell adds one `--plugin-dir` per folder),
  not as installed plugins, which would need the settings file and the host's install paths. A
  link is followed only within the skill or plugin it is in, `skills/`, `plugins/` and
  `CLAUDE.md` count only as themselves (not links), and settings files, credentials, history and
  `.git` stay out however they're reached. Everything the guest gets this way the agent can send out through its routes, which the
  setting's description and the user guide say.
- **No agent runs on the host.** Upstream's host agents are still in the code, kept so the fork can
  rebase, and three gates make them unreachable. `ThreadLaunchService` turns a `root` or `worktree`
  launch into a VM launch and refuses an existing worktree. The runtime policy refuses every turn of
  a non-VM thread, since a host thread can get one without any launch (a message, a delegated child
  sharing its parent's folder, a rollback). The provider registry lists every provider outside
  `VM_DRIVERS` as unavailable. All ACP agents share one driver there, so for them it says nothing: an instance runs only with a
  recipe for its login VM, and its own command, arguments and variables are dropped. A command of the user's own runs only on
  `vm:prove:acp`'s server ([`VmAcpCommands`](../../apps/server/src/vm/vmAcpAgents.ts)), and no flag, setting or variable may allow
  one. A new way to start an agent must pass the first two. Nothing stored or sent turns the
  gates off: [`HostThreads`](../../apps/server/src/hostThreads.ts) exists only for upstream's tests,
  and no production code may provide it. MCP refuses a VM request bound for a linked environment
  (`McpToolAccess.routed`): a peer that predates VM threads drops the unknown field and starts a host
  worktree.
- **Host threads are archived, not converted.** Each is archived once and stays readable;
  unarchiving one makes it visible, but no turn starts in it. The archive removes no worktree,
  checkpoint or branch and runs no settle script. Every start looks for more, because the desktop
  app can import them.
- **A server without VMs runs no agents, and says so.** Clients take the reason from
  `vmAvailability` through one resolver
  ([`agentsUnavailable.ts`](../../packages/client-runtime/src/agentsUnavailable.ts)). There is no
  fallback to the host.
- **Defaults refuse.** `VmRuntime` and `VmThreadWorkspace` are `Context.Reference`s whose defaults
  fail, and the proxy policy denies everything when the thread or settings can't be read. A terminal
  opens only in a thread's VM, so one whose thread can't be read doesn't open.

## Guest proxy

[`VmProxy`](../../packages/vm-firecracker/src/VmProxy.ts) answers every guest connection, with the
policy from [`VmNetworkProxy`](../../apps/server/src/vm/VmNetworkProxy.ts).

- **Deny by default.** Routes are keyed by host name (`api`, `git`, `mcp` under `t3.internal`).
  Any other host, any path or method a route doesn't serve, plain HTTP to an allowlisted host, and
  a `CONNECT` that fails a check get a 403 and a blocked-request event. Routes check the
  normalized path and forward that path. A new route is a new hole in the VM: give it its own
  deny rules and tests in `VmProxy.test.ts`.
- **The connection names the VM.** It is the one whose socket the connection arrived on, never one
  from request content, which only picks [among its threads](#threads-of-one-vm). The policy is read
  on every request, so allowlist edits and branch changes apply at once.
- **Credentials are injected on the host.** The guest holds only a placeholder. Routes drop the
  guest's `authorization`, `x-api-key` and cookies (the MCP route also `origin`, `forwarded` and
  `t3-*` headers, except the two that only shorten the list of tools) and add the real credential per request. No credential, token, or host
  environment variable goes into the guest or its disk.
- **A host can send a credential back.** The guest picks the request, and honest hosts return some
  headers (a request id, an allowed origin). So [`credentialRedaction`](../../packages/vm-firecracker/src/credentialRedaction.ts)
  takes the credential out of response headers, `TRACE` is refused where one would be added, and
  trailers and 1xx answers aren't passed on. Bodies aren't scrubbed: a host that writes request
  headers into one shows the credential. What the guest's own request held stays in the answer, or a
  host that repeats requests would tell a guest which of its guesses is the secret. Three ways to
  confirm a guess remain. The host repeats something past the start of a body, encoded other than by
  percent-encoding, or put together from parts. It repeats something it stored from an earlier
  request. Or it returns the credential itself beside the guess.
- **No request follows one with a body on an intercepted connection**, whether or not a credential was
  added. A body the two ends frame differently could swallow the next request, with a credential added
  by then, into something the guest can read. For the same reason the guest's `Connection` header can't
  drop `Content-Length`.
- **What a VM may reach is resolved in one place.** [`VmAccess`](../../apps/server/src/vm/VmAccess.ts)
  puts a thread's own changes over its project's settings: the allowlist, credentials and MCP servers,
  the forge choice, the readable projects and the threads handed over. The proxy, setup builds, the
  MCP routes, the forge and thread tools and page drawing ask it per request, and what can't be read
  gives nothing. A thread stores what was chosen for it, per entry, and follows its
  project live for the rest. Never drop a choice because it equals the settings: they can widen
  later, and it, or a copy of it, would widen with them. An off host also beats a wildcard that
  covers it, an off credential a wildcard's, and a credential reaches no host that isn't allowed.
  Between download only and all requests, the most specific entry of both lists decides, so either can
  be the exception to a wildcard of the other. Never match one list alone: ask `vmHostReach`.
  A client may lose a draft's choices only where the user sees it before sending, so load balancing
  never moves a draft that has some.
- **Codex's route opens only what a turn needs, by exact method and path, per kind of login**
  ([`codexRoute.ts`](../../packages/vm-firecracker/src/codexRoute.ts)): the model's answers, the
  model list and Codex's own web search, which most models can only do through a request of its own. The
  host's login can do far more there, so don't open a path by prefix, and a request made for one kind of login
  never goes out with another. The guest's login is a placeholder
  without an account id, and only the host names the account. Never pass on a 401: Codex would try to renew the
  placeholder. Codex asks for a WebSocket first, by `CONNECT` although it is plain HTTP; answering
  that tunnel with a 426 sends it to HTTP at once, while a refused tunnel costs each turn seconds.
- **The host's own Codex judges and renews its login**
  ([`CodexVmCredential.ts`](../../apps/server/src/provider/Drivers/CodexVmCredential.ts)). ChatGPT's
  refresh tokens work once, so a second spender signs the user out: T3 Code only reads the access
  token, and asks a Codex started in `CODEX_HOME`, without a turn, to renew it. Killing that Codex before
  it has saved the new login signs the user out as well, so nobody who waits for it may end it, and a
  server's stop waits for it. Instances with one home take turns: Codex's own lock covers only the saving.
  Every other Codex on the host (status checks, limits, sign-in, texts) gets an address for renewals
  that nothing listens on, and waits at its start for a renewal that is due. Never let one of them renew,
  or wait for a turn: they hang, get killed and overlap. The Codex that renews also says
  which login, endpoint, workspace routing and managed policy apply. A VM can't apply a policy or
  special routing, so those are refused with the reason, as is any setup the route doesn't cover;
  never fall back to plain ChatGPT. The kind of login fixes how the guest's app-server starts, so
  another kind ends it, and the next message starts a new one.
- **Losing access closes what is open.** On every change of settings or a thread's own access the
  proxy checks its open connections again and closes those to hosts now off, those that sent a
  credential the host no longer gets, and those that may be uploading to a host now download only. A connection made while that runs checks itself. Pages drawn on
  the host are left out: their connections end with the drawing.
- **Access belongs to the VM.** All [its threads](#threads-of-one-vm) have the same, and a change
  through any of them is for all. Ask for access by thread and let `VmAccess` find the VM's record.
- **Only a client with `providers:manage` changes access.** That holds for settings and for a
  thread's own changes, narrowing included, at launch, in a scheduled task and later. One thing
  needs less: moving a task to another project drops the access chosen for it, which was about the
  old project, and moving it back doesn't return it. Its threads then follow their project. Agents
  can't change access: no tool takes it, a thread an agent makes from a VM starts with an exact copy
  of its maker's, an agent in a VM can't schedule tasks, and `t3_mcp_server_update` refuses any
  change that gives VM threads another server, command or environment for one. What a reduction
  takes from the VMs below is the server's doing, on the authority of the change that caused it.
  Never back access with
  `t3.json` or anything else in the repository: the guest edits and pushes repository files, so that
  would let the agent widen its own sandbox.
- **A credential the user gives one VM is not a choice of its access.** A guest asks with its own form
  of `request_secret`, and the answer goes to
  [`VmGivenCredentials`](../../apps/server/src/vm/VmGivenCredentials.ts), in the secret store by VM.
  Keep it out of the thread's record: that is copied to threads an agent starts, sent to clients and
  replayed from events. It ranks below every credential of the settings, off ones and wildcards
  included, so neither the guest nor a hasty answer can swap one the user set up; a setup build and
  its image's key leave it out (`vmOnly`), or VMs would stop sharing images and one VM's credential
  would end up in another's; and it goes before its VM does, so a failed delete can't leave it to a
  VM made again under the same id.
- **Any process in the guest can open that card**, and the one for a higher task limit. Both go
  through one gate ([`VmCards`](../../apps/server/src/vm/VmCards.ts)), or a guest refused one kind
  would go on with the other. The server writes every word but the reason,
  the limits count for the VM and the VMs it started rather than for a thread, and a declined host
  stays declined for all of them until the user, not an agent, writes in one. The guest may name only
  headers known to carry credentials (`isVmRequestedHeaderName`), because it would otherwise pick one
  the host returns. The answer is checked again when it
  comes, against the access of that moment and the card's own host, and takes `providers:manage`,
  as other changes of access do. The host shows as it is on the wire (`xn--`), never decoded.
- **`CONNECT` reaches only public addresses of allowlisted names.** Port 443 only; never IP
  literals or `*.t3.internal`. The name is resolved once, refused if any address is local
  (`isLocalAddress`), and dialed only at the checked addresses so a rebinding answer can't slip
  in. `checkConnect` does this for guests and for
  [pages drawn on the host](#t3-mcp-in-vm-threads). A tunnel is plain TCP unless its host has a
  credential or is download only.
- **TLS is intercepted only to add a credential or to hold a host to downloads**
  (`vmNetworkCredentials`, stored like the allowlist, its values in the secret store like MCP
  variables, and the allowlist's entries that say so). F10 Code reads all traffic with such a host, so the
  places that let a user choose either have to say so. The proxy ends the guest's TLS
  with a leaf from its CA and re-sends each request over a new, verified connection to the
  addresses the `CONNECT` checked. The credential belongs to the `CONNECT`'s host, so a request
  whose `Host` names another (a shared CDN or virtual host) is refused, and the policy is read per
  request. The CA's key stays in `<T3 home>/vm/proxy-ca.pem`, shared by servers on that home so a
  VM one restores trusts what another signs. The guest fetches the certificate from
  `ca.t3.internal` at boot only (`t3-ca-setup`), into a system bundle that links into `/run`, and
  clients that ship their own roots get it through `VM_GUEST_PROXY_ENV`. A VM saved before the CA
  was made therefore cold-boots instead of restoring.
- **Download only means `GET` and `HEAD` without a body**, decided before the host is dialed. The
  kind of registry can add requests that its tools need: npm's audits, so far. They are matched by
  method and the exact end of the path, because a private registry has a path before it, and never
  with an escape or a dot segment, which the host could read as another path. Only headers the npm tools need go with them. The audit's body isn't
  checked, so a guest can send anything there that the registry will take. This limits uploads, not
  leaks: the address of a `GET` can carry data, and some hosts act on one. Nor does it limit another
  host on the same CDN that is allowed all requests, whose tunnel the proxy can't look into. Git over
  HTTPS fetches with `POST`, so it is refused at its first `GET`, whose text Git shows. The git route,
  the forge tools and the user's MCP servers are other grants, which this doesn't narrow.
- **Git on the host runs nothing from a project's files.** A push from a VM can put any file on a
  branch the user then checks out, so hooks run only in VMs. [`HostGitSpawner`](../../apps/server/src/process/HostGitSpawner.ts)
  wraps the server's one spawner and gives every child process config that turns hooks off, so Git
  that `gh` or another tool starts obeys it too. Where the repository's config takes a file from a
  work tree, or a command that isn't known to be safe, Git doesn't start at all: Git always reads that
  config, and no option or variable leaves out one include. Commands are a list of accepted forms
  ([`hostGitCommand`](../../packages/shared/src/hostGitCommand.ts)), not a search for bad ones: a tool
  goes on it only once you know what it reads in the folder it runs in, since that is what a push
  controls. A refused merge driver or diff command doesn't rule Git out: every call gets a stub in its
  place that prints the reason. A list of Git commands that need one would be wrong, because a user's
  setting can change what a command does (`merge.autoStash` makes a fast-forward pull merge). The
  stub fails instead of merging as text, or a lock file would silently get another result than the
  project asked for. Git and the tools around it also get `PATH`, and the variables that programs
  load code by, without project folders: a push could add a `git` there. Git clears our config for a push to a repository on this computer, so such a push turns
  its hooks off through `--receive-pack`. The git route starts Git without that spawner, so it applies the
  same rules ([`hostGit`](../../packages/shared/src/hostGit.ts)) itself. Code that starts Git any
  other way brings the hole back. Since `pre-push` never runs, the driver uploads Git LFS files
  before a push. `.lfsconfig` is a project file too: its address counts only for the remote's own
  repository, because the upload carries the user's credentials.
- **With a remote, the project's repository is a mirror.** A VM thread works on the branches of the
  project's remote: `origin`, or the only one it has. Among several without an `origin` nothing says
  which is the project's, so its VMs get an error instead of a guess. The route has the host fetch the
  branches into `refs/t3/mirror/` and serves those as the guest's. Never prune or fetch into
  `refs/remotes`: users keep more there than branches (`origin/pr/*`), and a pruned ref can be the last
  thing holding a commit. A push still moves `refs/remotes/<remote>/<branch>`, as `git push` does. The
  user's own branches go stale and may hold what they never meant to share, so a guest never sees
  them, not even by name. A failed or slow fetch serves the last one, and only the server log says so,
  since an advertisement can't carry a warning. Without any remote, the repository is the remote: its
  branches are served, and a push to one checked out in any work tree is refused, since T3 Code never
  touches the user's files.
- **The route serves a repository made for each request.** It holds the branches the guest may see, as
  plain refs, and borrows the project's objects. Hiding refs in the project's own repository would
  depend on config the project controls, and could not rename a mirrored ref to a branch.
  It serves smart HTTP only (the dumb protocol would serve the object store as files) and speaks
  protocol v0 on purpose: v2 lets a client fetch a hidden checkpoint commit by id. T3's own refs of
  the thread are in it too, but a clone doesn't ask for them. Its branches come from several
  repositories, and a pair such as `dev` and `dev/x` would fail the guest's whole fetch, so only one of
  them is served: the thread's own while its remote can take it, else the project's remote's.
- **`localChanges` is the one way unpushed work gets into a VM** ([`VmLocalChanges.ts`](../../apps/server/src/vm/VmLocalChanges.ts)).
  The thread's start is then a commit that may be on no remote, so don't take a start commit for a
  published one. The uncommitted files are a second commit on top, made with an index of its own, that
  only this VM can fetch, until its first push or save, under a ref the guest applies and drops. It must
  never become a start, a parent or part of a layer or setup image: a push would publish it, and other
  VMs would get it. Only the user's own launch may ask, with the HEAD and the fingerprint of the files they were shown; an agent or a
  schedule would hand over files nobody looked at. The fingerprint is of paths and kinds of change: an
  edit to a file they saw is fine, another file in its place is not. The refs hold the content of the
  user's files, so a launch that starts no thread must take them back. The server notes a capture beside
  its own database first and clears what a crash left from that note alone. A sweep of the repository's
  refs would delete those of another F10 that uses it, whose threads this server can't know.
- **Git must delete nothing through that repository.** The objects in it are the user's and nearly all
  the refs that need them are missing, so to `git gc` the user's unpushed branches, stashes and
  reflogs are garbage. Receive-pack starts maintenance after a push by default; the route turns that
  off. Maintenance runs in the project's repository instead, where every ref is, after the mirror's
  fetch and apart from the guest's request. It deletes no objects (`gc.pruneExpire=never`): a guest
  may be fetching, or building a push on, what the mirror just dropped. It starts once an hour at most,
  since objects it may not delete would make Git ask for it after every fetch. When the server stops, it
  ends all of the maintenance's processes and waits for them to remove their locks: systemd kills what
  outlives the server, and a lock left behind blocks the user's own Git.
- **A push must bring what it publishes.** Git accepts a push of any commit the object store has, and
  lets a pack build on any object there. A guest that knows a hidden commit's id could so have it
  published, or quoted in a commit of its own. The pre-receive hook therefore takes only packs that
  stand alone (the route tells the guest's Git `no-thin`), and only objects that are in the pack or
  that the served branches reach. The guest may push a commit that the host has too: its Git sends
  that again, because the host doesn't say so.
- **Pushes run in T3's own hooks directory**, written for each push; Git silently skips a hook it
  can't execute, so the route refuses pushes when it can't. Any branch may be pushed, one at a time;
  deletes, tags and other refs are refused. Only the upstream push, to the remote a `git push` there
  would use (the project's unless `pushRemote` or `pushDefault` names another), and the mirror's fetch get
  the host environment: the pre-receive hook reads it from a file in that push's hooks directory, so
  receive-pack and the processes it starts never hold it.
- **A rewrite is leased on what the VM has, not on what it says.** At each push the host asks the
  repository it pushes to for the branch's commit, and pushes with `--force-with-lease` at that, or at
  "doesn't exist", so the remote refuses once anyone has moved it. The mirror's value won't do: with a
  `pushurl`, `pushInsteadOf` or `pushDefault` it is another repository's, and it can lack the branch.
  Neither does the old value in the guest's push, which is whatever the route just advertised. So the
  host asks the VM whether `/workspace` has the commit, and otherwise pushes without force. A guest
  that lies about it gains what it had by fetching first.
- **A pull request's branch goes only to its recorded head.** Preparing the branch writes
  `branch.<name>.t3-push-target` in the host repository's config, which no guest can write, and the
  route pushes there or refuses. No local branch is made: the head is kept in `refs/t3/pull-request`,
  for while no remote has the branch. It goes with the last thread on the branch. Once a thread has
  pushed, a new VM starts from the branch where the push went, or from the pushed commit when it's
  gone there, never from this head or another remote's branch of that name. The route chooses the
  target once and hands it to its hooks: if a hook chose again, the remote pushed to could be another
  than the one whose own hooks and config were checked. It must not follow the branch's upstream
  instead: a new branch cut from `origin/main` has that as its upstream, and its push would land on
  main.
- **A push the upstream remote refuses is refused in the guest too.** Agents trust `git push`'s exit
  code, and a warning after a push that landed only on the host went unread. So the pre-receive hook
  pushes upstream before the repository takes anything, while the objects are still in quarantine.
  Whatever Git would refuse after that hook, the hook has to check first, or the remote gets a push
  the host doesn't have. The guest gets a fixed reason and the server's own `remote:` text, never Git's
  other output, which names the remote's URL (and any token in it) and host paths; a remote on the
  host's disk names such paths in its answers too, so those are left out.
- **`git push -o local-only` keeps work without the remote.** It exists so a VM's disk can be deleted
  while offline, or where the user can't push. It writes a ref of the VM's own under
  `refs/t3/vm`, never a branch or a remote-tracking ref. Only a push that contains it clears it; one
  that doesn't says that it is still there, and a later save may replace only what the VM has.
- **A new VM starts where the thread left its branch** ([`startOf`](../../packages/vm-firecracker/src/gitRoute.ts)).
  Until the first push that is the recorded start, even when the remote has a branch of that name by
  then: it is someone else's. After it, the remote's branch, or the thread's last pushed commit once
  the remote has dropped the branch. A local-only save goes before these, unless a later push went past it
  without containing it: then the pushed branch is the newer work, as after a rebase. A new branch's
  name is checked on the remote itself, since the mirror can be old, and all these refs go with the
  VM.
- **User MCP servers run on the host, one process group per MCP session.** `mcp.t3.internal/servers/<name>`
  reaches the environment's stdio server `<name>` only while it is opted into VM threads
  (`vmThreads`, off by default, set with the server like its command) and on in the thread's
  access, read per request; anything else is a 403 like an unknown host. The path must be exactly one valid
  server name, so it can't name a T3 route. A project's own server of that name is another command
  and doesn't carry the opt-in. [`VmUserMcp`](../../apps/server/src/vm/VmUserMcp.ts) relays the
  guest's streamable HTTP to the server's stdio with the MCP SDK's HTTP transport and spawns it
  from the config the thread's session resolved, in an empty folder of its own (a VM thread has no
  host checkout) and a process group of its own, so wrappers such as `npx` go with it. A guest
  controls when processes start: only an `initialize` the SDK would accept starts one, one at a
  time per thread and server, only so many a minute, and only so many sessions at once. Don't go back to
  one session per thread: Codex opens one for each subagent and more beside a turn, and they
  would end each other. A start ends the sessions without a request for some seconds, since an agent that was killed
  can't end its own, but never one in use: with too many of those the new one is refused. The
  process ends with the session, the opt-in or command (checked again once it has started, so a
  change during the start isn't missed), or the VM leaving `running` for `stopping`, `stopped` or
  `absent`; not on `starting`, since a restored guest's Claude already runs then. Closing signals
  the group and doesn't wait, so no guest request waits on another process exiting. Its command
  and environment never reach the guest, which gets only the URL (`ClaudeVm.ts`, `CodexVmConfig.ts`). HTTP servers
  aren't offered: their credential would need its own route.

## Project layers

A thread's `/workspace` is an overlay in the guest: a read-only squashfs of the project's
repository with a checkout (`vdc`, the project layer) below, the thread's data disk (`vdb`) above.
A project's threads share its layers in their VM root's `layers`, so a thread's disk holds only what
it changes. The store is [`projectLayers.ts`](../../packages/vm-firecracker/src/projectLayers.ts).

- **A layer holds only what the git route serves.** The host builds it by fetching from the
  repository the route makes for a request, never a local clone or a copy of `.git`. The build
  runs with no system or user config, so no hooks or filters, and it leaves out anything that names
  the host.
- **A disk is bound to its layer for life.** An overlay's upper layer is only valid over the lower
  layer it was made over, so a layer never changes once built. Each thread directory holds a hard
  link to its layer (`layer.sqfs`), made before the data disk and removed after it. New disks get
  the newest layer until it is a week old; after that a new one is built, and existing disks keep
  theirs.
- **The link count is the reference count.** A sweep removes a layer's name in the store only when
  it is the last name (link count 1) and new disks wouldn't get that layer. Removing a name can't
  take a layer from a disk that links it, so nothing drifts or needs reconciling after a crash.
  Servers sharing a T3 home need no shared lock either: `link` retries once if another server
  swept the layer first. Don't add counters, database rows, or copies of layers.
- **The host never parses a disk the guest wrote.** Data disks are never mounted, checked, or
  compacted on the host (no `e2fsck`, `debugfs`, or hole punching). The guest gives back what it
  deletes itself: it mounts the disk with `discard`, and Firecracker punches the holes in the file.

A project's setup (`vmSetup` in the repository's `.f10code.yaml`, then the project settings' own)
names files to copy and has a script to run. What the script changes in the guest's root, never in
`/workspace`, becomes an image in the same store, apart from the layers. A thread links it twice:
`setup.img`, which `t3-init` lays over the image's root before systemd starts, and `home.img`, whose
`/home/agent` is under the thread's own home.

- **Setup runs in a VM, never on the host.** A setup image is made in a VM of its own
  (`runSetup`), booted with `t3.setup=build`: its guest agent runs commands as root, and `t3-setup`
  runs the scripts in a chroot over an overlay whose upper is on a scratch disk, then writes that
  upper as squashfs onto a raw writable drive. Its proxy connections carry `setup`: the thread's
  own allowlist and credentials, and no route but the CA's, since the result is shared and must hold
  nothing of the thread that built it. The settings' setup comes from the server's settings only,
  like the allowlist.
- **A setup sees only the files it copies.** Its `/workspace` holds what the patterns match in the
  thread's starting commit, without a `.git`. So the image can be shared by every branch where those
  files are the same, and a change to any other file makes no new one. Whatever else a setup gets to
  see of its thread or commit (the branch's name, the commit, a tag) must go into the image's key, or
  one branch's result reaches another where it doesn't belong. Git matches the patterns, on the host, in the mirror's
  object store: nobody's config or hooks apply, and links and submodules are left out. Not even a copied
  `.gitattributes` applies (`--attr-source`, Git 2.41): it could write a file at many times the size that was
  counted. The size of the commit's tree is checked before the patterns, since Git holds every match in memory and a
  few small trees can name millions of files.
- **`.f10code.yaml` is a stranger's input.** Anyone who can push a branch, a pull request's author
  included, writes the file the host parses. It is bounded in size and refuses aliases, tags and unknown
  keys ([`f10ProjectFile.ts`](../../packages/shared/src/f10ProjectFile.ts)); the patterns, and what they
  copy, have limits too. The YAML library's own duplicate check and pretty errors are off because they take
  seconds on a hostile file.
- **The home is shared, not copied.** Package stores and toolchains are several GB, in hundreds of
  thousands of files. Copied to each new disk they cost that much disk and most of a minute, so the disk
  holds only an overlay's upper. That overlay is only valid over the home it was made over, so
  `home.img` stays for the disk's life, like the layer, while `setup.img` changes with the VM image: after that the
  root has the new setup and the home the old one with the thread's changes. `redirect_dir=on` lets the
  agent rename folders that came from the setup, as `rustup` does. The setup runs with the agent's `HOME`,
  or its caches would be where no tool looks, and `t3-setup` gives the home to the agent once, before the
  image is written: a `chown` in a thread would copy every file up. A disk made without a setup has its whole
  home on it. One that lost its `home.img` doesn't boot: what is written to the bare upper would hide the setup's files
  later.
- **The host never boots a thread's VM as a setup build.** Only the host sets `t3.setup=build` on
  the kernel command line, and only for `runSetup`'s VM; that boot alone runs the guest agent as
  root. The chroot gets none of `/run` but the CA bundle, so systemd's and D-Bus's sockets can't
  start processes that outlive it, and its PID namespace ends every process it left.
- **A setup build holds only its setup's lock.** It runs for up to the setup's and the capture's
  timeouts, so other disks of the repository, and Delete VM's sweep, don't wait for it; the
  repository's lock covers only listing, linking and sweeping.
- **Equal setups share an image, whichever branch they come from.** That includes a pull request's
  from a fork: with the same files, scripts and access, its setup is the one the default branch would run,
  and its author has no way into the image but what the network answers ([SECURITY.md](../../SECURITY.md)). A thread gets the setup of the commit its branch starts
  from in a new VM, so a new branch has its base's.
- **What a setup is made from comes from the mirror, never the project folder.** The commit is read
  as the git route has it for the thread, after a fetch, or offline from the last one. The default branch,
  which an existing disk falls back to when its own branch is gone,
  is the commit the remote's own `HEAD` named, which the mirror's fetch keeps in
  `refs/t3/remote-head` by the remote's address, so that another remote under the same name starts
  without an answer. Beside it is the branch that `HEAD` names, the one answer for what the picker, a launch
  and a scheduled task take as the default: a commit alone can't tell it from another branch at that commit. Never take it from the user's `origin/HEAD`, which goes stale when the branch is
  renamed, or from a usual name: anyone who can push, a guest included, could then push a `main` that
  other threads start from. Without a remote it
  is the branch checked out in the project folder.
- **A setup image is untrusted guest output, for its project's guests only.** The host never mounts
  or reads it: it cuts the file to the length the guest reports and hands it to later guests of
  the same project as a read-only drive. A project's setup can change anything in its own guests,
  T3 Code's units included: root in the guest is within the project's grant, and nothing on the
  host trusts a guest. `t3-setup` still restores the link to the bundle with the proxy CA, which
  `update-ca-certificates` replaces, so an ordinary setup doesn't break credentialed hosts. Its
  key holds the project, so projects on one repository never share one.
- **Threads share a setup image only while their access is the same.** The key also holds the hosts
  and credentials the build may use, values included: an image made with more could carry what a
  narrower thread may not have, and one made with less would leave a wider thread's setup half done.
  The access is read again before a disk links one, and if it changed during the wait the thread
  starts over; an image built under more than one access stays with the thread that built it. One
  made with a thread's own changes goes with the last disk that links it. File names and logs show
  the access only as a hash keyed from the proxy CA's private key, or a weak password could be
  guessed from it. The price is a new build for new
  disks after an allowlist edit or a rotated token. A disk keeps the setup it was made with.
- **What a setup image is made of is its name.** It is named with SHA-256 hashes of the image it
  was made over (its inputs and the file's identity, which a local rebuild changes) and of the
  project, that image, the access, both scripts, and the path, mode and blob of each copied file; a new
  disk gets the newest fresh one with its hash. The commit is not in it, and neither are the patterns:
  only what they match counts. A thread without a setup gets no setup VM, no extra drives and the plain
  boot arguments. Its store and link count work as a layer's do. Since each change to a lockfile makes
  another image, a sweep keeps only the newest few that no thread links, for each VM image, as servers
  sharing a T3 home can have different ones. An image made with a thread's own access is removed with
  the last disk that links it, however fresh.
- **A setup image is only booted over the image it was made over.** Unlike `/workspace`, the
  root's overlay keeps nothing, so a disk is not bound to its setup image: a cold boot over an
  updated image first links the thread's setup image for it, made then if needed. A resume from
  hibernation is no cold boot: a VM that runs without its setup keeps its processes and gets the setup
  at its next cold boot. The image a
  thread's link was made over is found from its name in the store, so a thread whose project is
  gone still boots while the image is unchanged. Otherwise a disk keeps the setup it was made
  with.
- **A failed setup fails only a new disk's start.** An invalid `.f10code.yaml`, a nonzero exit or the
  timeout stores nothing, and the start fails with what is wrong in the file or the end of the setup's output, so no disk is created without the setup its
  project asks for. An existing disk has work on it that nothing else does, so it must boot whatever
  became of Git, the remote or the setup. When its branch is gone, it gets the default branch's setup
  over an updated image; when that has none or no setup can be made, it boots without one, a notice in
  the thread says so, and the next cold boot tries again. A new disk never falls back to the default
  branch: the host may just not have the thread's branch yet, and the disk would keep the wrong setup,
  so its start fails instead, even if no setup is known, since nothing says the branch has none.

## The VM image

An image is `rootfs.ext4`, `vmlinux` and `firecracker` in a folder of its own,
`<T3 home>/vm/images/<hash>` ([`guestImage.ts`](../../packages/vm-firecracker/src/guestImage.ts)).
The hash (`imageInputsHash`) covers what the files are made from: the guest files in
[`packages/vm-firecracker/image`](../../packages/vm-firecracker/image), which the server bundle
inlines, and the sha256s of the host files (Firecracker, the launcher, bwrap and the kernel)
that the server bundle carries ([`hostFiles.ts`](../../packages/host-files/src/hostFiles.ts)),
or that a dev checkout recorded with `vp run vm:image`. Each file's `<name>.inputs` records its share, so a
folder an interrupted download left half-made is completed, never booted.

- **A server only touches its own folder.** It computes the hash from its own guest files and
  boots, downloads into, or builds only that folder, so servers of different versions sharing a
  T3 home (an installed server, dev servers) never replace each other's image, and a dev
  server never boots one made from other guest files than its checkout's. The hash covers the pins,
  unlike CI's `rootfsInputsHash`, because servers with one root filesystem and different
  Firecracker or kernel pins would otherwise overwrite each other's pinned files.
- **A sweep removes folders nobody uses** ([`imageFolders.ts`](../../packages/vm-firecracker/src/imageFolders.ts)):
  one unused for 14 days that no thread links, except the two most recently used. A boot rewrites
  the folder's `last-used` before it links anything from it; that file's mtime (or the newest of
  the folder's, before its first boot) is when it was used. Thread directories hard-link
  `rootfs.ext4` and `vmlinux`, so those link counts say whether a VM holds the folder, hibernated ones
  included, as in the layer store. Servers sharing the home sweep it in the background at start and
  after each boot's mark, with no lock: the sweep moves a folder aside, checks it again there, and
  moves it back if a boot marked or linked it meanwhile; a sweep that finds something another left
  aside settles it the same way. A boot whose mark finds no folder fetches it again, or on a dev
  server reports it missing for `vp run vm:image`. The flat image servers from before image folders
  kept in `vm/images` itself is swept by the same rule, moved aside the same way; such a server
  downloads it again if it starts a VM afterwards.

- **Packaged servers download the root filesystem; nothing builds it on the host.** CI builds
  `rootfs.ext4` from the guest files and publishes it under their hash, which the server computes
  from its bundle, so the image it fetches is the one made for its own guest files
  ([release runbook](../operations/06_f10-release.md#vm-root-filesystem)). The server checks it
  against the sha256 its bundle carries, never one the bucket names: a guest reads the
  project and uses the proxied logins, so who can write the bucket must not choose its files. There is
  no local fallback: a packaged server needs no Podman or
  e2fsprogs for the image, and a failed download fails the VM start, which the next one retries.
- **Only packaged servers fetch it.** A dev server's guest files may be ones CI never built, so a
  missing folder makes its VM threads unavailable, and `vp run vm:image` builds the checkout's
  folder locally with rootless Podman.
- **The first VM start fetches it.** A home without any image doesn't make VM threads unavailable;
  the first start waits for it, so a home where nobody starts a VM never downloads one.
  Availability checks only report the missing image, so a client can say what the first start
  will do. Once the home has an image, a new version's folder downloads in the background, as an
  update.
- **There is one image, and it is the server's.** No setting points elsewhere, so every image a
  packaged server boots is one made for its guest files. Projects customize it with a setup run
  over it ([Project layers](#project-layers)), never with a replacement image the server can't
  keep in step with them.
- **VM starts wait for it.** A start holds while the image downloads and refuses one the server
  can't complete, so a guest never runs units or scripts from another server version.

Neither the thread's agent program nor the guest agent is in the image. Each VM boots with a read-only drive (`vdd`)
holding the agent from the server's own bundle, in `<T3 home>/vm/agents`
([`guestAgentDrive.ts`](../../packages/vm-firecracker/src/guestAgentDrive.ts)), and one
for one Claude version from `<T3 home>/vm/claude`
([`VmClaude`](../../apps/server/src/vm/VmClaude.ts)). A Codex thread's VM gets Codex's drive
([`codexDrives.ts`](../../packages/vm-firecracker/src/codexDrives.ts)) in the same slot instead,
still mounted at `/opt/claude`: the image names that place. A Claude update, or a T3 Code update that
changes only the agent, needs no new image, and the agent a VM runs is always the server's own.
A VM with Claude may get one more, after Claude's: the user's config ([Fail closed](#fail-closed)),
which `t3-user-config` mounts at `/opt/claude-user` and binds over the agent's `~/.claude` before
the guest agent starts.

- **A VM thread runs its instance's host version.** Host and VM threads then behave alike, and
  the provider's existing update path updates both. A release whose `manifest.json` doesn't list
  the server's Agent SDK among its tested versions, or can't be reached, falls back to the SDK's
  own pin, whose checksum ships with the server.
- **A release is trusted only with Anthropic's signature.** Its `manifest.json.sig` must verify
  against Anthropic's release key, pinned in
  [`claudeSignature.ts`](../../packages/vm-firecracker/src/claudeSignature.ts), before the
  manifest's checksum or tested versions are read. A missing (403/404) or bad signature, or a
  binary that doesn't match the signed checksum, blocks the VM start instead of falling back,
  since it may be an attack rather than an outage; other failures fall back to the pin. Anthropic
  signs releases only from 2.1.89 on
  ([setup docs](https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing)), so an
  older host version runs the pin without asking for a signature. Drives made before signatures
  were checked have the old name (`<version>.sqfs`, now `<version>.verified.sqfs`); sweeps remove
  them, so none is ever booted.
- **Codex runs our pin, never the host's version.** Its checksum ships with the server, and the host's
  own Codex is never asked: guest and host are different installs, so upstream's compatibility list, which is about
  the host's, must not decide about a VM thread. A mismatch blocks the VM start. [pins.md](../../.agents/skills/rebase/pins.md) says how to raise it.
- **The agent's drive comes before Claude's.** The guest's mount units name drives by order: a
  setup image and its home come between them, and the kernel's `t3.setup=` and `t3.home=` arguments
  tell the guest they are there (`t3-claude-generator`). VMs without Claude (the runtime's own tests) have no drive for it.
- **The user config drive is made at each boot and named by its files' hash.** It sits beside
  Claude's drives, and a changed file is a new drive, so
  hibernation's inputs cold-boot a VM whose config changed. The guest's binds are read-only and
  sit over its own files, which return when a boot has no drive; the script never mounts onto or
  through a link the agent left in `~/.claude`.
- **Drives are named by version (the agent's by its hash) and never change.** Servers sharing a T3 home only ever add the
  same files. A VM opens its drive at boot and isn't bound to it like a disk to its layer, so a
  version no instance runs can be removed at any time without reference counting.

## T3 MCP in VM threads

- **Default deny.** A VM thread's MCP caller is marked `vm` (also when its thread can't be read),
  and a VM caller lists and calls only the tools in `VM_THREAD_TOOLS`
  ([`contracts/src/vm.ts`](../../packages/contracts/src/vm.ts), enforced in
  [`McpInvocationContext.ts`](../../apps/server/src/mcp/McpInvocationContext.ts)). The gate is a
  global visibility on the MCP HTTP transport, covering list and call, `tool_search`, `tool_call`,
  resources and prompts, plus a refusal in `McpToolAccess.routed`. Every tool, including any added
  later, is denied to VM threads until it is added there.
- **Add a tool only if it acts on the calling thread, its tasks in the VM or its project's repository,
  and reads nothing on the host.** Other threads, projects, files, previews, devices, settings, and
  forge credentials are all ways out. Threads the user lets the VM read are the one exception.
- **Only an access change hands over a thread, never a mention.** A chip in the composer looks like
  the user's act, but a pasted link makes the same one, and the server can't tell them apart. So a
  handover is an entry in the VM's access (`handedOver`), which needs `providers:manage` on every path,
  and the composer offers it beside a mention that can't be read.
- **What a VM may read is a set of thread ids, made before the query**
  ([`VmThreads`](../../apps/server/src/vm/VmThreads.ts)), for each call. List, search and timelines get
  the set, since filtering their pages would show in counts, cursors and which hits fit under a limit.
  A timeline's rows are checked by the thread each came from: a fork shows its source's. Host threads
  are never in the set, even if one is recorded as handed over, since their text has host paths, files
  and output. Answers name each field and each item type they give, so new ones stay out until someone
  adds them, and a refusal reads the same as a thread that doesn't exist. What an agent read is in
  its own transcript from then on, for whoever can read that.
- **The forge tools take no repository and no head.** Host threads' `pull_request_*` and `ci_logs`
  take any repository the user's account can reach, and creating one works in the project folder,
  where it could push the user's own commits. A VM gets forms of its own over
  [`VmForge`](../../apps/server/src/vm/VmForge.ts): the repository is the project's remote as the git
  route picks it (never `upstream`, `GH_REPO` or what `gh` has set as default there), on github.com
  only, and is named in every request to GitHub. A pull request is opened only from the claimed
  thread's recorded branch, where the git route sends it, and only if this VM pushed it; the worst
  a false claim gives is the branch of another thread in the same VM. `base` must be a branch that
  the remote has. No tool takes a repository from a linked pull request, since guest
  output can make links. Text the guest sends in a search must stay quoted, and what goes into one
  unquoted (a cursor's date) must have a strict form, or `repo:` in it reads any repository.
- **A watched pull request is checked again at every read.** A watch lives on a link, clients start
  them too, and access can change while one runs. So for a VM thread
  [`PullRequestWatchReactor`](../../apps/server/src/orchestration-v2/PullRequestWatchReactor.ts) asks
  `VmForge.mayRead` before each read of the forge and again before the wake, and otherwise ends the
  watch with a fixed notice. A wake puts text in front of the agent that nobody asked for, so it has
  only the number, the results and the quoted, cut names of checks: no comments, title or URL. An
  agent that pushes on each failure would go on without anyone looking, so watches end after a number
  of wakes since the user last wrote, and a VM and those of its tasks have a few at once. A guest also
  decides what its commands say they did, and pushes when it likes. Each read that prompts goes
  through `VmForge.promptRead`, limited per VM tree, and what it refuses waits for the next sweep, so
  no VM can keep the server from other threads' watches. The link and watch reactors both read after
  a merge command and share one grant for it. Were the second refused, a later sweep would wake the
  agent for its own merge. An answer that fails, from Git, ssh or the
  database, is never a "no": nothing is read meanwhile, and only a long failure ends the watch, with
  a notice that says so.
- **What a VM's command says it opened is linked like on the host, only not without end.** The link may
  be of any repository or forge, since agents open pull requests in forks' parents, on GitLab and
  under renamed repositories, and asking `mayRead` would drop those. `VmForge.mayLink` instead
  limits how many such links a VM tree adds and has open, with the layers of a claimed stack. A link wakes no agent and gives it no text
  of the forge: only a watch does, with its own `mayRead`.
- **A client loads nothing by itself that a VM thread wrote, except from the thread's allowlist.** An
  image address can carry what the agent read, and the reader's app is outside the guest's network. So
  every surface that turns a thread's text or tool results into a request asks `vmAllowsLoad`
  ([`pageNetwork.ts`](../../packages/shared/src/pageNetwork.ts)) first, with the address as the loader
  will get it. The live allowlist comes with `VmState`, and one that isn't known allows nothing. It
  has download-only hosts too, since such a load is a `GET`, so nothing that runs a script may use it. A new
  view of a thread's content has to say whose it is (`ContentThreadContext` and `HostFilesContext` on
  web, `ThreadContentProvider` in `apps/mobile`, `imagePolicy` in `apps/mobile-nitro`): on web and in
  `apps/mobile`, text of no thread counts as the host's and loads anything, as in the pull request
  screens. An allowed host's redirect is followed anywhere, and a VM agent's text quoted in a host
  thread follows the host thread's rules.
- **A check on the text only holds if the renderer can't read it another way.** Nitro's Android
  renderer finds images by its own rules, with no hook to refuse one, so `markdownWithBlockedImages`
  leaves no `![` that isn't an allowed image in one fixed form. All others get a zero-width space,
  which copying inline code, or a code block that isn't plainly fenced, takes along. An SVG can name any other host, so
  a VM thread's SVG is stripped of what it would load (`selfContainedSvg`) or shown as an `<img>`.
  Firefox looks up the hosts of links on plain HTTP pages, so the web app turns DNS prefetching off.
- **A page of a VM's loads nothing from a download-only host**, nor by a wildcard that covers one.
  Nothing on a client can hold a page's script to downloads, and a page's headers can't leave a name
  out of a wildcard. So previews, visuals and MCP apps all get `vmPageHosts`, which is less than the VM
  has. Which hosts a page was refused for this comes only from the proxies the page went through and
  from what an app's server declared (`previewBlocked`, `blockedHosts`), never from the page, which
  could name any host for the user to open. A visual's are stored at the end of its file, which the
  server always writes, so nothing in the page can stand in for it.
- **The host draws a VM thread's HTML page, and only draws it.** `html_preview` and `html_render`
  ([`HtmlRender.ts`](../../apps/server/src/htmlRender/HtmlRender.ts)) run the host's headless Chrome,
  since the reader's own browser shows the same page anyway. A path the guest names, for the page or
  an image in it, is opened in the guest (`VmWorkspaceFiles.readAgentFile`) and never reaches a host
  file API; without a guest the call fails. Chrome always has its sandbox here, whatever
  `T3CODE_SERVER_BROWSER_SANDBOX` says: heights then go unmeasured and a preview fails. Its network is
  a proxy of its own (`VmProxy.servePage`) that shares the guest proxy's `CONNECT` checks and has no
  routes and no credentials, so the page gets less than the guest, never more. An empty or unreadable
  allowlist means no network. In the Flatpak, headless Chrome has no sandbox to start, so the desktop
  app draws every thread's pages ([Remote](./05_remote.md#the-desktop-draws-agents-html-in-the-flatpak)),
  and without it nobody does. Stored pages are counted on disk against a per-thread limit, because a
  guest can call the tool without its agent, and then no turn names the page. Deleting the thread
  deletes such pages once its VM is gone. The browser is hostile input's to fill, so it runs in a
  systemd scope with a memory limit and VM threads share one drawing slot. Without systemd scopes
  (no user manager, macOS) and in the desktop app's window nothing limits its memory. Everything
  read of a page on the server's one thread, its HTML and its console output, must stay linear in
  its length: a pattern that backtracks lets a guest stop the server for minutes.
  [`scripts/vm-prove.ts`](../../scripts/vm-prove.ts) checks from the guest that only these are listed.
- **A VM's servers are shown by a browser on the host that can only reach that VM.** One headless
  Chrome per VM ([`VmBrowsers.ts`](../../apps/server/src/preview/VmBrowsers.ts)) draws the tabs and they are
  streamed, on the user's own desktop too: a native view or the preview tunnel would put the guest's
  page in the client's network and profile. Everything the page opens goes through a proxy of that VM's own
  ([`vmPreviewProxy.ts`](../../packages/vm-firecracker/src/vmPreviewProxy.ts)), where loopback
  names lead into the guest and other names pass the guest proxy's `CONNECT` checks. It is SOCKS and not
  an HTTP proxy, so the page keeps its `localhost` origin (HMR, secure context) and WebSockets need no
  case of their own. Chrome never proxies loopback by default, so `<-loopback>` is what keeps the page off
  the host. The VM comes from the thread's record, never from a URL. What to keep:
  - Chrome gets none of the server's environment. Given the session bus's address it moves itself to a systemd scope
    of its own, and the memory limit is gone. Without a scope no VM page opens. In the Flatpak the desktop
    [starts it](./05_remote.md#a-vms-servers-in-the-flatpak-have-a-chrome-of-their-own), and without one no VM page opens.
  - Only an open connection keeps the VM running, so a page without one lets it hibernate while somebody looks.
    Hidden pages lose theirs after a while. A connection wakes a hibernated VM but never boots a stopped one.
  - Playwright keeps an object for every request, frame, worker and dialog of a page until its tab closes, so a
    rate limit alone lets a page fill the server's memory. Chrome's events pass an allowlist with each text cut short
    ([`vmBrowserTransport.ts`](../../apps/server/src/preview/vmBrowserTransport.ts)). Before passing one more, find
    out what Playwright keeps of it.
  - Chrome's answers wait behind all that its pages make it say, so one page can stop every tab of its VM. The server asks
    the browser for a sign of life: a page that drowns it crashes, and then the browser ends. Closing a tab, a viewer that
    leaves and the server's stop each have their own limit, and nothing of a VM may be awaited where all threads' tab
    events pass.
  - A draft becomes a VM thread, so it gets no tab at all: one of the host's browser would stay in its panel.
  - The server list is read through `VmRuntime.peek`, which holds no lease, so watching it never keeps a VM awake.
  - The page picks its own URL and title. A client that fetches anything for them (a website icon) carries data
    out past the allowlist.
- **The guest never holds a T3 token.** (A [login VM](#login-vms)'s are the proxy's own, and good for nothing outside that VM.) The guest's MCP config names `mcp.t3.internal` with no
  headers. For each request the proxy reads the thread's current MCP session and injects its token
  only if the registry says it was issued to that thread as a VM thread; a host-thread credential
  would open every tool.
- **The user's servers are a separate grant.** A VM thread's session keeps only the user servers
  opted into VM threads and on in its [access](#guest-proxy), and the guest reaches them on their own route
  ([Guest proxy](#guest-proxy)), never through T3's server. Codex takes its servers only as it loads a
  thread, so after a change the next turn loads it again, unless work in the background would end with it. An ACP agent gets
  these servers and T3's only if it takes MCP over HTTP: stdio servers and MCP over ACP would need the host. After a change it is
  ended, and another one loads the session with them; one that can't load sessions keeps running with the servers it has: those
  turned off are refused at each use, and new ones don't reach it. `t3_mcp_server_update` runs commands on
  the host, so it must stay out of `VM_THREAD_TOOLS`.

## Hibernation

An idle VM, and every VM at server stop, except a [login VM](#login-vms), is snapshotted into `<thread>/hibernation/` and restored
by its next start, so what the agent left running survives
([`FirecrackerVmRuntime.ts`](../../packages/vm-firecracker/src/FirecrackerVmRuntime.ts)). Its
memory then belongs to one moment of its data disk.

- **A snapshot is used once and never outlives a cold boot.** Restoring memory over a disk that
  moved on since corrupts the guest's file system. `vmstate` alone makes a VM restorable: it lands
  by rename when complete and is deleted at load, before the guest runs. `memory` stays as the
  file the running VM's next diff snapshot writes into, never restorable without a new `vmstate`.
  A cold boot, and every stop but a hibernate, deletes the whole directory, and a boot never
  restores over a disk it just created; anything that rewrites the data disk in place must delete
  the directory first.
- **A thread says when its VM lost what ran in it.** Each start leaves an `unstopped` file in the
  thread directory. A stop somebody asked for removes it, and so does a hibernate that finds no
  process of the agent user outside the sessions of the thread's agents: those led by a program in `/opt/claude`, and
  the persistent processes, since an ACP agent can be run by the guest's `node`. A cold boot that finds it writes a notice,
  whatever ended the VM. A new way to stop a VM for the user must remove it too.
- **A restore resets vsock.** It drops guest agent connections and guest connections through the
  proxy socket (so does starting any snapshot, made or not: a VM that runs on after one reattaches
  its persistent processes), so an idle VM hibernates only when it has neither: agent connections hold runtime
  leases, a background command of a thread with a [login VM](#login-vms) holds one for some hours and then pauses with the VM, and the
  proxy counts connections, except ones that never sent anything (an HTTP client's
  spare). A new channel across vsock must be counted the same
  way, or hibernation silently cuts it. The exception is a persistent process (a VM's Claude, Codex or ACP agent): its
  agent session is detachable, so it holds a lease only while awake and is reattached by id after
  a restore (Codex and ACP agents answer requests outside turns too, a rewind for one, so each holds the VM awake until
  its answer, an ACP agent's for a few seconds), and connections to `mcp.t3.internal`, only ever the agent's, don't count either (its
  `subscriptions/listen` stream and a user server's event stream stay open for as long as it
  runs). A user server's host process ends with the VM's running, so a restored guest starts a
  new session with a new one. A cold boot or any
  non-hibernating stop ends it, and so does an agent restart, so the agent's unit kills
  everything it started. A server stop kills guest sessions after `sync`, before the
  snapshot, because restart recovery re-runs interrupted turns.
- **A persistent process can be gone before the host hears of it.** The guest agent reports an exit once
  nothing else holds the process's output, and a busy machine adds to that. So a message that reuses an
  open session first asks the guest (`stillRuns`): sent into a dead process, it waits or fails, or upstream gives
  up the agent's own conversation for an empty one. Nothing was prompted by then, so opening a new
  process repeats nothing. A killed process is in `/proc` for a while with its locks, the one on Codex's
  thread among them, so that counts as ended, and the answer waits until it is gone.
- **A restore keeps the boot's config and reopens its files by path.** Each boot records what it
  ran over ([`hibernationInputs.ts`](../../packages/vm-firecracker/src/hibernationInputs.ts)), and
  a different input cold-boots. A new drive, boot argument, or machine setting goes into that
  record, or a restore silently ignores a change to it.
- **Firecracker sees only relative paths, and its boot files are hard links.** It starts with just
  its API socket and log, and every boot and restore configures it through the API, so the paths
  it stores in a snapshot are relative to the thread directory, its working directory. The
  thread directory links the kernel, rootfs and drives, so a hibernated VM restores over exactly
  the files it booted with while image and drive updates replace theirs; a cold stop and
  **Delete VM** drop the links. Everything under a VM root must therefore share a file system.
  The host reaches `run/` through a short link in the runtime directory (the Unix socket path
  limit). The serial console goes to `serial.log`, written by Firecracker and capped per process
  by its rate limiter, not read by the server.
- **The server's stop never waits on a VM's stop job.** At shutdown that job queues behind the
  server's own unit, so waiting deadlocks until systemd kills the server; after the snapshot the
  server kills the unit instead. SIGHUP (closing terminals, session scopes) stops the server like
  SIGTERM, or Node's default exit would skip hibernation.
- **Whoever stops the server must outwait the save, from the inside out.** The server's own limit is
  the shortest, then the service launcher's, the gateway's, and the desktop's or the systemd unit's;
  one that fires early leaves its VMs running and unsaved until the next start. The server says it
  is saving (the link's INFO, the launcher's IPC) because everything else, a hung server included,
  keeps the short limit.
- **The guest clock stops while hibernated.** The guest agent steps it to the host's clock
  (`/dev/ptp_kvm`, built into the guest kernel) when Firecracker's VMClock device signals the
  restore through `/dev/vmclock0`, before the host's first command; `phc2sys` in
  `t3-clock.service` keeps it there between restores. KVM offers `/dev/ptp_kvm` only while the host's
  own clocksource is the TSC, which it often isn't on a server that is a VM itself. So the host's ping,
  its first request after every boot and restore, also carries its time, and the agent sets the clock
  from that when it can't read the device. The host only sends it: nothing comes back that it relies on.
  Between restores such a guest follows no clock and drifts by what NTP corrects on the host, usually a
  second or two a day, until its next restore or boot.

## VM state is derived, not persisted

`VmRuntime.state` derives a thread's VM status (absent, stopped, starting, running, stopping, and
why the last boot failed) from its directory and the live Firecracker process, and clients stream
it with `subscribeVmState`. There are no orchestration events for it. A VM changes state without
any command (idle hibernation, crashes, host reboots, startup reaping), so a persisted status
would be wrong after each of them until something reconciled it. A derived value can't disagree
with the process.

A killed server takes its VMs with it. The guest's ext4 journals names at once but writes new
files out later, half a minute by default, so files that weren't written yet came back empty and a
commit left a broken repository. `BOOT_ARGS` makes the guest write them out after a second or two,
so a killed server costs about the last five seconds, ext4's journal interval. A real power cut is
untested. Provisioning and each checkpoint end in `sync`, so those seconds are never a new VM's
repository or a finished turn's work. A turn that is still running can lose its last seconds, a
commit among them. Git's `core.fsyncMethod=batch` doesn't help, as `/workspace` is an overlay.

**Delete VM** is `ThreadManagementService.deleteVm`, behind a guarded RPC. It refuses while a
thread in the VM has an active run, keeps the threads and the mirror, and dispatches nothing; the next
`ensure` recreates the VM, and the next turn resumes from the mirror. It leaves a `deleted`
file in the thread's directory in the T3 home, also for an isolated VM, whose slot is freed, so the state tells a deleted VM from one never made without
clients reading the thread's history; thread deletion passes `forget` and leaves nothing.
**Stop VM** (`stopVm`) takes the same lock and refusal and only stops the VM, dropping a
hibernated one's snapshot: the way back from **Hibernated** that keeps the disk. Archiving stops it
too, under the same lock but deliberately without the refusal, since the archive is already ending
the turn and waiting on it would leave the VM running. Thread deletion queues
a `vm.delete` outbox effect, which is safe to replay after process loss.

### What a new disk still lacks

Two things about a disk can't be derived, so `VmThreadWorkspace` keeps a file per VM in the T3 home for
each: the checkout isn't done (`vm/unfinished`), and the project's action on creation still has to
run (`vm/project-setup`). They say what is pending on this disk, not what state the VM is in, and are
made with the disk. They are on the host because the guest could otherwise claim the action ran.

- **The action is part of a turn's start** (`VmCreationAction`), not of the launch, where upstream runs it
  for a host worktree. The disk is made at the start, and after **Delete VM** by a message that no launch
  goes with. A terminal can make the disk first, and the mark waits for the next turn.
- **The mark goes with any outcome after which the agent works on the disk**, a failure it didn't wait for
  included. Rerunning then would change files under the agent's work. A script with no exit code
  leaves it: the VM or the server stopped, and the disk may have half of its work.
- **Project scripts never use a caller's path or a host shell for a VM thread.**
  `ProjectSetupScriptRunner` reads the thread's record for the folder and opens the shell with
  `TerminalPtyOverride`. Without the VM layers it fails.
- **An open guest shell holds a lease**, so the runner closes a script's shell when it ends, whatever its
  exit code. A creation script's history stays for the next time its terminal is opened.
- **A settle script may start a VM but never makes a disk**: `ensure` with `needs: "disk"`.
- **`openPty` has its own time limit in the runtime.** The terminal manager opens a shell uninterruptibly, so
  a guest that never answers would otherwise hold Cancel, Stop and the server's one settle slot, and
  a timeout around the manager couldn't end it.

## Proving a change

`vp run vm:prove` starts a throwaway server, runs a real Claude turn in a VM thread, then probes
from inside the guest through the thread's VM terminal: host files, network, allowlist,
credentials, push policy, MCP, hibernation (with idle timeouts of seconds), and shutdown. It takes 2 to 2.5 minutes. Run it after changing the runtime, proxy, git route,
guest image, MCP allowlist, or a provider's VM mode. It needs KVM and an image from
`vp run vm:image` on the temporary directory's file system, since threads hard-link it
(`--images` names the `vm/images` folder holding it; on a tmpfs `/tmp`, build one there with `--base-dir`), and spends a few cheap Claude
turns: one that asks for a credential, and one with three small delegated tasks. From `~/.f10/userdata` it copies only the chosen instance's settings and secrets,
read-only; it also reads that instance's Claude login and `gh auth token` to search the guest for
them, and never prints them. Pass `--claude-instance <id>` for a signed-in Claude
instance (default `claudeAgent`). It exits 0 when every check passed, 1 when one failed (an
isolation gap) or anything stopped the run once it was probing, and 2 when it stopped before that.
Only 2 is safe to try again: a gap can be what stopped the rest.

A check can also be skipped, or shown as missing when nothing reported it: on a host whose VMs only
run contained, everything about isolation and a second VM is. Such a run still exits 0, so read the last line,
or pass `--strict`, which fails for either. The checks are listed in
[`checks.ts`](../../scripts/vm-prove/checks.ts); a new one goes there too.

Each nightly must pass it first ([runbook](../operations/06_f10-release.md#when-vmprove-blocks-a-nightly)),
on x64 only and without a real Claude:

- `--server <t3>` proves a packaged server instead of the source: the `.deb`'s, or an unpacked
  archive's. It has no TCP port, so the harness is a client on its host socket, and it downloads its own image. Use
  the checkout of the commit it was built from.
- `--scripted-claude <port>` answers for Anthropic from
  [`scripted-claude.ts`](../../scripts/vm-prove/scripted-claude.ts), which knows the harness's prompts: change
  one and you must change the other. Released servers only talk to `api.anthropic.com`, and
  nothing in the product may learn another address or trust its certificate, so the host must
  send that name to 127.0.0.1 and let the user listen on 443. That is easy on a throwaway runner and wrong on your own computer.

`vp run vm:prove:codex` ([`codex.ts`](../../scripts/vm-prove/codex.ts)) proves the same for Codex, and what the host runs
of it, against a scripted OpenAI and with made-up logins. Each nightly must pass it too; `--host-codex` names an unpacked Codex release of the pinned version, which plays the host's. Its server is an entry of its own ([`vm-codex`](../../apps/server/scripts/vm-codex/server.ts)) that
provides `VmCodexScript`. Never let a flag, setting or variable of a real server provide that: it
sends logins to another address. Run it after changing Codex's drive, route, logins or `CodexVm.ts`, and with
`--part parity` after changing what VM threads of both agents share.

`vp run vm:prove:acp` ([`acp.ts`](../../scripts/vm-prove/acp.ts)) proves ACP agents, with upstream's scripted agent and one that does as
told, in the thread's VM and in a login VM ([`acp-login.ts`](../../scripts/vm-prove/acp-login.ts)), all run by the guest's `node`. Its part
[`acp-opencode.ts`](../../scripts/vm-prove/acp-opencode.ts) runs the real OpenCode with a scripted model that asks for every built-in tool. [`acp-opencode-threads.ts`](../../scripts/vm-prove/acp-opencode-threads.ts) has its threads stop, crash, delegate, renew a sign-in and go. They need no login. What upstream's ACP code does on the host is also checked without a VM, by
[`AcpVm.test.ts`](../../apps/server/src/orchestration-v2/Adapters/AcpVm.test.ts). Run both after changing `AcpVm*.ts` or how a persistent process
runs. Each nightly must pass every part except `opencode-many`, which needs more memory than a runner has.

For a free turn in a VM, dev servers have the `vmReplay` provider instance
([replay.ts](../../apps/server/scripts/vm-replay/replay.ts)): the guest is unchanged, and the proxy's
provider route answers from recordings. Three rules keep it from weakening the route:

- **The server decides, never the guest.** Each request to the provider route looks up its thread's
  provider instance and is answered before that route reads the network policy or a credential. A
  thread that can't be read is refused, because it might be a replay and must not reach the provider.
  Only that route changes: a replay thread keeps the project's allowlist, network credentials, git
  push and MCP servers, like any VM thread.
- **It can't ship.** `__F10_SERVER_BUNDLE__` removes the proxy's branch and the import of the
  recordings from every bundle, and the server build fails when a bundle holds either.
- **It is saved as its own driver, never as `claudeAgent`.** Usage, project import and other readers
  of the settings take every `claudeAgent` instance for an account of the user's, and read
  `~/.claude` for one without a home. Loading and saving settings enforce this, so readers need no
  exception for it. The entry only turns the replay on or off, and servers without the replay ignore it.

Proxy and git route policy tests run without KVM; tests that boot a VM are gated on KVM and the
image.
