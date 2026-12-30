# Security

Report vulnerabilities
[privately on GitHub](https://github.com/CodeWitchBella/f10code/security/advisories/new). The
[security policy](.github/SECURITY.md) covers disclosure and reports about upstream T3 Code.

The rest of this file is for agents and maintainers auditing T3 Code or triaging
reports. It defines who is trusted with what, which boundaries a real finding
crosses, and what is intended. The reasoning behind each boundary lives in
[environment auth](docs/internals/04_environment-auth.md),
[remote environments](docs/internals/05_remote.md), and
[VM threads](docs/internals/18_vm-threads.md); read those before reporting
in their area.

## The model in one paragraph

An environment is a T3 server running as an OS user. Agents and terminals run
only in VM threads, each in a Firecracker VM that reaches the host only through
the server's guest proxy. Clients gain authority by pairing, which issues a
scoped session. A full-scope session still equals the server's OS user, because
`providers:manage` sets commands the server runs on the host: provider binaries
and the user's MCP servers. Security here is about who can obtain a session,
what each session type can reach, and whether revocation and ceilings hold, not
what a full-scope session can do once issued.

## Principals

| Principal                                                                     | How it gets in                                                           | What it may do                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Anyone who reaches the port                                                   | Network                                                                  | Read the environment descriptor, pair with a valid one-time credential, run OAuth flows. Nothing else.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Full-scope client (desktop, paired browser or phone, `t3 auth session issue`) | Pairing, token exchange                                                  | Everything the server's OS user can do. This is the default grant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Narrow client                                                                 | Pairing link with explicit scopes                                        | Only the RPCs and routes its scopes allow. Can never widen its own grant.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| MCP client (outside agent, subject `mcp-client`)                              | OAuth on `/mcp`                                                          | Only `/mcp`, within a read-only grant or a runtime-mode ceiling. Every other route rejects it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Linked environment (peer link)                                                | OAuth client `t3code-peer-link`, refused while F10 Code has linking off  | Off today ([peer links](docs/internals/05_remote.md#peer-links)). With linking on: work it starts carries its `linkOrigin` and never exceeds the access it was paired with. A thread moved here arrives the same way; only a user of this environment can adopt it, which lifts that limit for that thread.                                                                                                                                                                                                                                                                                                                                |
| Agent in a VM thread                                                          | Its VM, through the server's guest proxy                                 | Through its proxy only: the Messages API (credential added on the host), its repository (the remote's branches; push to any branch, force-push only over commits it has, no deletes or tags), HTTPS to the hosts its thread allows (with the credentials the user set for them or gave the VM, added on the host), `VM_THREAD_TOOLS` (reading and watching its project's GitHub pull requests, reading their CI logs and opening new ones with the user's account, unless the user turned that off, and reading the VM threads it may, among them), and the user's stdio MCP servers opted into VM threads, run on the host. Nothing else. |
| Guest link                                                                    | A gateway session for one share, without scopes                          | Read one thread and propose messages. Only the guest routes accept it; no RPC, WebSocket or MCP path does.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Signed asset URL                                                              | Minted with `filesystem:read`                                            | One file, by device and inode identity, until it expires; a VM thread's file by its version in the guest.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Webhook sender                                                                | A task's webhook URL, plus its signing secret when the task requires one | Start that one task's run with content of its choosing. Nothing in the request is trusted beyond the signature check.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ntfy server and network on an end-to-end encrypted (RTC) route                | Signaling relay (F10's open server by default, or self-hosted); paths    | Relay or drop sealed, signed signaling and DTLS traffic, and see the metadata listed in the [encrypted route](docs/internals/05_remote.md#end-to-end-encrypted-route). Reading, altering, replaying, or forging signaling or channel data, or pairing a device, is a finding.                                                                                                                                                                                                                                                                                                                                                              |
| Managed policy                                                                | Admin-deployed file, read at startup                                     | Ceilings and locks the server enforces for every client. The Flatpak can't read the file, so it has none.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Preview pages, HTML renders, file previews, agent output                      | Rendered by clients                                                      | Untrusted content. It must never run script in the app's origin or reach Electron IPC or Node.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

## A real finding crosses one of these

1. **No credential → session.** Any route or socket granting access without
   a valid credential, or a pairing credential redeemable twice.
2. **Scope escalation.** An RPC, HTTP route, or MCP tool running without its
   declared scope; pairing or token exchange widening a grant; an
   `mcp-client` session reaching a non-`/mcp` route; a read-only MCP grant
   calling a write tool.
3. **Mode or policy escalation.** An agent, MCP client, or peer link acting
   above its runtime-mode ceiling, `linkOrigin`, `T3-Mode-Limit`, or managed
   policy.
4. **Guest escape.** A guest reading another thread, acting beyond
   proposing messages, or surviving a closed or replaced share.
5. **Revocation that doesn't take effect.** A revoked session, device key,
   pairing link, or peer link that still works. Documented exception: signed
   asset URLs last until they expire.
6. **Credential exposure.** Tokens or secrets reaching logs, traces, telemetry,
   socket URLs (outside short-lived tickets), the access read model,
   or error messages. A token sent to an address that has not answered as the
   expected environment, or a token paired over HTTPS sent over plain HTTP.
7. **Impersonation and egress.** Another process impersonating an
   environment; endpoint discovery, previews, or webhooks used to reach
   arbitrary hosts (SSRF).
8. **Client-side code execution.** Untrusted content running script in the web
   origin, the desktop renderer, or with access to preload or IPC.
9. **Filesystem writes escaping workspace path rules.** Reads are separate:
   `filesystem:read` intentionally covers the whole OS account.
10. **VM thread escape through T3 Code.** A VM thread's guest reading host
    files, credentials or other repositories; reaching a host, network
    address, or server route outside its proxy routes; deleting a
    branch, pushing anything but a branch, or overwriting commits on a remote
    that it hasn't fetched; writing the project folder, or a branch in it while
    the project has a remote; reading the user's unpushed branches there, or
    having a commit published that it neither was served nor sent;
    listing or calling a T3 MCP tool outside `VM_THREAD_TOOLS`; or reaching a user MCP server not opted into
    VM threads, the process of one that belongs to a thread of another VM, or its
    command, environment or secrets; having a request count as a thread that
    doesn't work in the VM it comes from; reading a thread that is neither in that
    VM, handed over to it by the user, nor a VM thread of a project the user lets
    it read, or learning that there is one; having a message, an agent or a task's
    new VM count as the user handing over a thread; messaging or stopping a thread
    that is neither in that VM nor a task delegated from it, or answering its
    questions; answering a permission request; from a task's VM reaching the VM it
    was delegated from; fetching files that another VM sent to a third; having more delegated tasks at once
    or started in an hour than the settings allow, counted over a VM and all
    that were made for its tasks (within one VM, task depth goes by what the
    caller claims, so it guides agents and stops no hostile guest); reading
    pull requests or CI logs of a repository other than its project's, or any
    with **Forge** off for its VM, by a call or by the server watching one for
    its thread; opening a pull request without that right, from a branch no
    thread of that VM has or that the VM didn't push, or in another repository;
    having the server read pull requests, or add links to them, without a limit;
    changing an existing pull request other than by a push to its branch; or an
    agent widening what its own or another VM may reach, raising those limits, or
    starting a thread that may reach more than its own does then. A task's new VM
    gets the files of the VM it was delegated from, with what isn't pushed or
    committed, and copies its access choices, without the threads handed over to it. What a VM loses later, in its own thread or through the
    settings, the VMs made for its tasks and for theirs lose too; one that keeps
    it is a vulnerability. The user can give such a VM more again in its own
    thread. A credential the user gave one VM alone stays until it is removed there.

## Intended, not vulnerabilities

- Turning **Forge** off for a VM doesn't take back a turn that was already queued
  to tell its agent about a watched pull request's checks. That turn still
  starts, with the names and results read while it was allowed. Nothing more is
  read from the forge for it.
- A command in a VM that says it opened a pull request links it to the thread, of
  any repository and also with **Forge** off, and the server then shows the user
  its title and state, read with the user's sign-in. Only so many links are taken
  from a VM. Its agent can see in its thread whether that pull request is open,
  closed, merged or unread, and nothing more of it.
- A full-scope session can run commands as the server's OS user. Leaking its
  token is serious, but the bug is the leak, not the commands. The same applies
  to a narrow session holding `providers:manage`: reaching via another route
  what its commands can already do crosses no boundary, though it can still be
  an ordinary bug, and reading a file via a route that does not check
  `filesystem:read` crosses none either. This stops at what the server's OS
  user cannot reach: another client's device, a managed-policy ceiling or
  lock, and access that outlives the session's revocation.
- `terminal:operate` and `orchestration:operate` give no shell on the host,
  since terminals and agents run in VMs. By design they still reach parts of
  it: any folder's Git repository by making it a project, any branch
  of its remote (or, without one, any branch no work tree has checked out)
  through a thread's pushes, loopback ports through the
  preview tunnel, the user's MCP servers opted into VM threads, the sandboxed
  Chromium that draws a VM thread's HTML pages (headless Chrome, or the
  desktop app in the Flatpak), and programs
  T3 Code starts for them (an editor on a file, a device's tools). Host access
  beyond this is a finding.
- The default grant includes `access:write`, so a full-scope session can mint
  more pairing links and sessions. They appear in Sharing & access, and "revoke
  all others" removes them.
- `filesystem:read` reads anything the server's OS user can read, including
  paths outside projects.
- Plain HTTP on a LAN or tailnet is the user's choice. `t3 serve` warns when
  advertising a non-loopback HTTP address. The iOS app allows arbitrary loads so
  it can reach these addresses.
- `access-control-allow-origin: *` on the environment API. Auth is a bearer
  header, so the wildcard grants nothing a caller without a token lacks.
- Rendered Markdown loads remote images and media from the host its author
  names, so that host learns the reader's network address and when the content
  was shown. A page in a preview tab can likewise start a download, as it can
  in a browser. It is a finding when the request carries a credential or names
  the environment it was rendered in, when it is made where the product says
  none is made, or when the app does for the content what the content could
  not do from where it runs (see 7 and 8).
- An `html_render` page from a VM thread reaches the hosts on the
  thread's network allowlist, except download-only ones, on port 443, straight from the device of whoever reads the
  thread. Those hosts learn that device's address and anything the page holds,
  and the browser, unlike the VM proxy, doesn't check which address an
  allowlisted name has. Readers whose browser can't enforce the limit are asked
  before the page loads, except on iOS. It is a finding when such a page
  reaches anything else in a browser that can enforce it, or when any other
  page gets this network: a host thread's, an attached HTML file, or a page
  shared by guest link.
- A hostile HTML page can freeze the app showing or previewing it for some
  seconds and take gigabytes of memory, by putting a huge text in its address,
  history state, frame names or a frame's console. Chromium passes these to
  its main process whole. A page that leaves its sandbox that way is a finding.
- Threads that work in one VM are one trust domain. Each can read and change
  the others' files, processes and transcripts there, and make its pushes, tool
  calls and requests count as theirs.
- A full-access agent can do whatever its VM allows without asking. Prompt
  injection that stays within the agent's mode is the provider's concern; one
  that lets it act above that mode is in scope (see 3).
- `T3CODE_DEV_AUTH_TOKEN` and dev startup URLs are administrative by design and
  ignored outside development servers.
- A webhook URL is a credential for one task. Unless the task requires a
  signature, whoever holds the URL can start that task's run, and the request's
  content, within the route's limits, is theirs to choose. It is a finding when
  a request starts a different task, runs without a signature the task
  requires, or has its values treated as anything but untrusted data. Tokens in
  or around the request remain covered by 6.
- The machine owner's own configuration. Whoever sets a provider's launch
  arguments, an environment variable, a binary path, or the endpoint or file T3
  Code points at already holds the OS account, so a value weakening their own
  setup is their choice. It is a finding when a narrower principal can set it
  for them (a narrow client, an MCP client, an agent below full access,
  repository content), when [managed policy](docs/user/managed-policy.md) locks
  the setting and the value still applies, or when the value leaks (see 6).
  Choosing a host does not make it trusted: what a configured endpoint can do
  to the server or its clients stays in scope.
- An ntfy operator or network path dropping or delaying an end-to-end encrypted
  route's signaling or traffic, or learning its metadata (topic names, IP
  addresses, sizes, timing). Availability is not a goal against them.
- The desktop reaches its own environment over WebRTC on loopback, so it
  runs Chromium with `allow-loopback-in-peer-connection` for the whole
  process. mDNS hiding of local addresses stays on. Only top frames in the
  main window's session pass the `media` permission check, so the window's
  own peer connections carry raw loopback, LAN and Tailscale candidates;
  frames inside it (MCP apps, including those allowed camera or microphone,
  and rendered HTML) see only mDNS names. Browser-panel pages and their popups get
  `default_public_interface_only`, so even with camera access their ICE
  candidates show no local address. It is a finding when a page outside the
  main window's top frame reads a local address from its candidates, or
  drives the window's local signaling.
- A custom frontend explicitly selected in the native desktop menu is trusted
  app code, including future edits, until the user clears or replaces it.
  Loading a frontend without that choice, or accepting a different server
  identity at a saved address without approval, crosses that boundary.
- VM threads are partial hardening, at the stronger of two levels the host
  allows. **Isolated**, `f10-vm-launch` runs Firecracker in a bubblewrap
  jail as one of the user's subordinate uids, one per VM, with no groups or
  capabilities, under Landlock and in an empty network namespace, so a
  Firecracker or KVM flaw that escapes the VM lands as that uid, with no
  access to the user's files or other VMs. **Contained**, it runs as the
  server's OS user (an empty network namespace and a read-only file system
  except the thread's folder, but no jail), and an escape lands as that
  user. Report Firecracker and KVM flaws upstream. It is a finding here when
  an escaped isolated VM reaches past its jail, network namespace or uid
  (the user's files, the user's session bus, another VM's) through
  something T3 Code set up, when a root-installed `f10-vm-launch` gives its
  caller more than ptrace of a launcher they started already does, or when a
  VM runs contained while `vmRequireIsolation` is on, or below a level its
  disk already ran at. F10 Code never runs anything as root itself: on
  Ubuntu, the user installs the `f10code-vm-launcher` package from F10 Code's
  signed apt repository, which they enable themselves, and it gives the
  root-installed `f10-vm-launch` an AppArmor profile allowing user
  namespaces. A user's processes can then get a user
  namespace with capabilities through it (ptrace a launcher they started, or
  join a namespace it made), as every process can where AppArmor doesn't
  restrict them. The launcher's pin check is no boundary against its caller,
  who can rewrite their own Firecracker between the check and the exec: it
  only keeps the launcher from running other programs under its profile
  beyond what that ptrace allows. The same package makes `/dev/kvm` 0666, as
  Fedora has it by default, since a VM's uid has no groups for a `kvm` grant
  to reach: every account on the host can then use KVM. The package's
  description and the user guide say so, so neither alone is a finding. What a guest sends where
  its grant allows (allowlisted hosts, Messages API requests on the user's
  account, the branches it pushes to the remote and whatever CI runs there, the
  pull requests it opens in the user's name, with any text and what GitHub and
  its bots do with that text (mentions, closing issues on merge, references in
  other repositories) and the workflows opening one starts, and
  its share of the user's GitHub quota) is within that grant. So is using a credential the user gave the VM on its
  one host, and asking for one: any process in the guest can open that card,
  within its limits. Response bodies aren't searched for credentials, so a host that
  writes request headers into one shows them to the guest. It is a finding when
  the value reaches the guest any other way, response headers and trailers
  included, or when a host that repeats requests confirms a guess of it. The last
  has known limits: a guess past the first 64 KiB of a body, encoded other
  than by percent-encoding, or put together by the host from parts; one the
  host stored from an earlier request; and a host that returns the credential
  itself. It is also a finding when the value reaches another VM, a setup build,
  an event or a log; when it is sent to another host or in place of a credential from the
  settings; when a client without `providers:manage` can answer; or when text
  from the guest can pass for the app's own on the card. The value is kept in
  the server's secret store, in a file only its user can read, not encrypted.
  Within the grant too is a project's VM setup: it runs as root in a VM
  of its own with the thread's allowlist and network credentials, from the
  server's settings and the commit the thread's branch starts from, and can
  change anything in the VMs it is for, T3 Code's units included, since guest
  root is in the VM. A thread gets the setup of the commit its branch starts
  from, and any branch of the project can make the image that others use, a
  fork's pull request included, when everything its setup can see is the same:
  both scripts, the path, mode and content of the files they copy, the hosts
  and credentials, and the VM image. All of that is in the image's key. An
  existing VM whose branch is gone gets the default branch's setup, by what the
  remote itself says that is, or without a remote the branch checked out in the
  project folder. So whoever can push a branch, an agent in a VM included,
  decides the setup of new VMs that start from it.
  What the network answers is not in the key, and that risk stays: whoever
  controls an answer (a package or tag they publish, a cache the thread's
  credentials can write to) can change it, have a thread make the image, and
  change it back. New threads whose setup is the same, the default branch's
  included, then start with that content as root in their VMs, for up to a week,
  and VMs made with it keep it. An agent that can push and delegate can choose
  when, since a few other setups push out an image that no VM uses. Locked
  installs check hashes; a setup's unpinned lines don't. It stays within one
  project and one set of hosts and credentials. It is a finding
  when a setup sees anything of its thread or commit that isn't in the image's
  key, when anything else changes an image other threads use, when a setup's
  file, patterns or copied files make the host use memory, disk or time without
  a limit, or when a setup build reaches more than its thread's allowlisted hosts, or its image reaches a thread
  with other hosts or credentials. The host never boots a
  thread's VM as a setup build: only the host sets `t3.setup=build`.
  While `syncUserConfig` is on (the default), the guest also gets a read-only
  copy of the Claude instance's `CLAUDE.md`, skills and enabled user plugins,
  which a prompt-injected agent can read and send out through those routes,
  and whose plugin hooks and MCP servers run in the guest; the user guide says
  to turn it off for sensitive content. It is a finding when anything else of
  the config folder reaches the guest (`settings.json`, credentials, history,
  a link out of a skill or plugin), or when the host runs anything of it.
  A stdio MCP server the user opts into VM threads (`vmThreads` on the
  environment's server, off by default) is a way out of the VM on purpose: the
  host runs it with its command and secrets, and the guest's agent can call
  any tool it exposes with the user's credentials and read whatever they
  return. Its command and environment never reach the guest, each thread gets
  its own process group, and one the user didn't opt in, or opted out of since,
  is refused. What an opted-in server's own tools do is within that grant; a
  guest making the host start processes without bound, or one outliving its
  opt-in or VM, is a finding.
- An attacker already running code as the same OS user. That includes one whose
  only move is to rewrite files that user owns outside a workspace: T3 Code's
  data directory, its installed helpers, the user's own config. Another OS
  account on the same machine is not this attacker; neither is repository
  content or an agent below full access, which write inside a workspace without
  holding the OS account.

## Where enforcement lives

- Session issuance, pairing, token exchange: [`auth/http.ts`](apps/server/src/auth/http.ts), [`auth/EnvironmentAuth.ts`](apps/server/src/auth/EnvironmentAuth.ts), [`auth/dpop.ts`](apps/server/src/auth/dpop.ts)
- Per-RPC scopes: [`auth/RpcAuthorization.ts`](apps/server/src/auth/RpcAuthorization.ts). It also enforces the scopes [`clientRpcPermissions.ts`](packages/contracts/src/clientRpcPermissions.ts) declares for client UI.
- MCP: [`auth/McpOAuth.ts`](apps/server/src/auth/McpOAuth.ts), [`mcp/McpToolAccess.ts`](apps/server/src/mcp/McpToolAccess.ts), [`mcp/threadAccess.ts`](apps/server/src/mcp/threadAccess.ts), [`mcp/linkOrigin.ts`](apps/server/src/mcp/linkOrigin.ts)
- Guest links: [`guest/GuestShareService.ts`](apps/server/src/guest/GuestShareService.ts)
- Files and assets: [`workspace/WorkspaceFileSystem.ts`](apps/server/src/workspace/WorkspaceFileSystem.ts), [`assets/AssetAccess.ts`](apps/server/src/assets/AssetAccess.ts)
- Managed policy: [`apps/server/src/policy`](apps/server/src/policy)
- Desktop preview isolation: [`preview/WebviewPreferences.ts`](apps/desktop/src/preview/WebviewPreferences.ts)
- VM threads: [`VmProxy.ts`](packages/vm-firecracker/src/VmProxy.ts), [`gitRoute.ts`](packages/vm-firecracker/src/gitRoute.ts), what of the user's Claude config crosses in [`claudeUserConfig.ts`](packages/vm-firecracker/src/claudeUserConfig.ts), [`vm/VmNetworkProxy.ts`](apps/server/src/vm/VmNetworkProxy.ts), the user MCP servers it runs for them in [`vm/VmUserMcp.ts`](apps/server/src/vm/VmUserMcp.ts), their pull request tools in [`vm/VmForge.ts`](apps/server/src/vm/VmForge.ts), the threads they read in [`vm/VmThreads.ts`](apps/server/src/vm/VmThreads.ts), `VM_THREAD_TOOLS` in [`mcp/McpInvocationContext.ts`](apps/server/src/mcp/McpInvocationContext.ts), the root-installed launcher's package in [`packaging/apt/vm-launcher`](packaging/apt/vm-launcher)

## How to audit and triage

- Name the precondition first. If a chain starts with "the attacker holds a
  full-scope token", it is a new vulnerability only if it widens that token's
  reach (2–3), outlives revocation (5), or shows how the token leaks (6).
- Name the actor next and what they can already do. If the only actor is the
  user on their own device, or a principal reaching the same outcome via a
  documented route, no boundary is crossed unless data goes somewhere they did
  not send it. It may still be a bug; report it as one.
- Read tests and comments beside the code before calling a behaviour a defect.
  They show author intent and are evidence, not a decision: a test can pin a
  behaviour nobody chose, and a comment can be stale. Only this file and the
  docs say what is intended. If only a test or comment supports a behaviour,
  report it and say so.
- Follow the claim to its effect. A guard in a caller, a schema, or a version
  check elsewhere often means the cited lines cannot do what the report says.
- Rate severity by what the actor must already hold, not the worst outcome
  named. Each of these lowers severity and none removes the finding: a narrow
  grant the owner chose to issue (the default grant is full scope); another OS
  account on the same machine; a host or service the owner connected turning
  hostile; a change that must land in the moment between a person's look and
  their action; a person acting on prepared input (opening a file, pasting,
  following a link); and an effect limited to resource use or a stalled
  client. A finding that needs none of these, or that yields a session, a
  credential, or code execution above the actor's grant, keeps its severity.
- Check the reported commit against `main`. Reports often trail fixes.
- Prove a finding with a failing test at the lowest layer that shows it, as
  [Verifying](AGENTS.md#verifying) describes. Do not run a PoC against
  `~/.t3/userdata` or any live environment; use a dev server on seeded data.
- Treat report attachments as untrusted. Extract them into an empty directory
  outside the worktree and read PoCs before running anything.
- Fix confirmed findings rather than filing them. Keep advisory details out of
  public PRs until the fix ships.
- When a boundary here changes, update this file and the internal doc that
  explains it in the same PR.
