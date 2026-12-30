# Environment authentication

The environment issues its own sessions and enforces their capabilities; no outside identity
service can log in to it. See [SECURITY.md](../../SECURITY.md) for the overall threat model.

## Scoped sessions and delegation

- **Narrowing only.** Pairing delegates a set of scopes. Exchanging a bootstrap credential can
  narrow a grant, never widen it. Client labels and device metadata have no authorization role.
- **`access:write` hands out what the session holds and revokes anything.** Every route that
  returns a credential to the caller requires `access:write` and every scope that credential
  carries: a pairing link, an MCP sign-in approval, a link code from a linked environment, and a
  guest link (which reads a thread). Revoking is not capped by the caller's scopes.
- **Why the default grant includes management scopes.** `providers:manage` already
  grants OS-user execution (it sets commands the server runs on the host), so withholding access
  management from the default grant would not be a real boundary. Narrower clients receive explicit scopes.
- **No recoverable secrets in read models.** Only the creation response returns a raw pairing
  credential; access listings expose metadata only.
- **A device key groups, it does not prove.** Access listings name the key a session is bound to
  (a hash of its public half), so a client can show one device's sessions on several environments
  together. Each environment reports its own keys and could name one that never connected to it.
  Clients therefore use a shared key only to group rows: a revoke goes to the environments the
  user confirmed by name and to no other. Revoking a session bound to a key ends every session of
  that key on that environment; one without a key ends alone.
- **DPoP binding.** Browser cookies, bearer tokens, and DPoP tokens share the scoped session model.
  DPoP binds tokens to a client proof key; an invalid proof must fail rather than fall back to
  bearer auth. Plain paired DPoP sessions renew in place so live sockets and Sharing & access rows
  stay stable; CLI sessions never self-renew so revoking cuts them off. The desktop app holds the
  host's local bootstrap secret and replaces an expiring or revoked local session automatically.
- **RTC sessions are paired DPoP-style sessions keyed by `kid`.** A device on the
  [end-to-end encrypted route](./05_remote.md#end-to-end-encrypted-route) holds keys, not a bearer
  token: its `rtc1:` key id is the session's `proofKeyThumbprint` (the prefix keeps RTC and DPoP
  thumbprints from matching each other), and its public keys and mailbox are stored at pairing in
  fork-only `f10_` tables ([fork migrations](./01_architecture.md)). A reconnect offer carries only
  the `kid`; the environment refuses a signer whose keys differ from the stored ones, then extends the
  session like a DPoP renewal. Only plain pairing links pair over RTC (CLI one-shot and peer-link
  grants are refused). Revocation ends the data channel through the same `awaitInvalidation` race as
  a WebSocket.
- **Retired Connect principals never authenticate.** Sessions and pairing links with upstream's
  `cloud-connect` subject are rejected at validation, not only removed by the startup sweep, so a
  failed sweep cannot leave one usable.
- **WebSocket tickets and per-RPC authorization.** Bearer and DPoP clients mint short-lived tickets
  over authenticated HTTP so long-lived tokens never appear in socket URLs. DPoP RPC tickets stay
  proof-key bound at upgrade. A successful handshake grants no extra authority: every RPC declares
  and checks its required scope in [`RpcAuthorization.ts`](../../apps/server/src/auth/RpcAuthorization.ts).
- **Secret references need `providers:manage`.** A request that names a secret for the server to
  read needs `providers:manage` on top of its method's scope, whether the reference is saved in
  settings or used once, as in a secret request answered with a reference. Typed values need only
  the method's scope. Clients hide the secret provider picker from sessions without it.
- **Project scripts need `orchestration:operate`.** Saving one needs it on top of
  `settings:write`, whether it arrives in a settings patch or a project update, because upstream
  runs saved scripts on the host. Nothing here does: `HostThreads` refuses host terminals, and the
  server refuses to save or run a scheduled task's gate script.
- **Backward-compatible scope evolution.** Token exchange intersects requested scopes with the
  pairing grant, dropping retired/unknown names and failing before consuming a link if none remain.
  Stored grants are never expanded when scopes split. Auth responses preserve legacy `scopes`
  alongside exact `permissions` so older clients and servers stay compatible.

## Non-standard principals

- **A guest's session opens only the guest routes.** f10-gateway makes the link, pairs each browser
  and names the share on the channel it opens; the session has no scopes, `EnvironmentAuth` refuses
  it, and the RTC http channel keeps it to `/api/guest/*`, which no other session and no plain HTTP
  request reaches. The share always comes from the session: a request that names one is only checked
  against it. The gateway knows who the guest is and the thread projection what they see, and either
  process may stop between the two halves of a change, so
  [GuestShareReconciler](../../apps/server/src/guest/GuestShareReconciler.ts) compares both rather
  than follow events. An expired share whose messages still wait for the owner stays on the thread,
  closed to the guest, until they are answered: only a share the gateway drops before its time closes
  with them. Turning guest sharing off pauses guests, so nothing is revoked for it, and routes answer
  `paused`, not `inactive`: a guest's browser deletes its keys on the latter.
- **MCP clients (`mcp-client`) are a separate audience.** Outside agents authenticate on `/mcp` via
  PKCE OAuth ([McpOAuth](../../apps/server/src/auth/McpOAuth.ts)), with stateless client
  registration so unauthenticated callers cannot grow server state. Users grant read-only access or
  a runtime-mode ceiling rather than raw scopes. Every non-`/mcp` HTTP and WebSocket route rejects
  `mcp-client` sessions (except the read-only thread relay and client-pairing routes restricted to
  [peer links](./05_remote.md#peer-links)). Every MCP tool must statically declare its access level in
  [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts), and thread-only tools must still
  refuse outside callers in handlers—hiding from tool listings is only discovery. A workflow run
  picks its own modes, so only a caller at the broadest mode a thread may run in here (full access,
  or an administrator's ceiling below it) can start or change runs, change what workflows store, or
  read webhook paths. Narrower callers can still read runs.
- **Local MCP commands belong to one provider session.** Only its current credential can use its
  gateway routes. Worktrees of the same project share discovery replies on disk. Keep credentials,
  command arguments and environment settings out of those files.
- **A project's worktree layout commands never run on the host.** `HostThreads` refuses them in
  `TaskFolders`, and a folder one laid out is kept whole, because removing only its checkouts would
  strand what the command set up. The rest of this entry is upstream's rule, kept behind that gate:
  they run only as a person approved them. The commands come
  from the project folder's `t3.json` and run as the server's OS user, so each runs only after a
  client session holding `terminal:operate` approved its exact text for that project.
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) is the only place they run and
  checks the approval, managed policy, and who asked at every run. Recording an approval is a
  client RPC only: `t3code/no-layout-command-approval-writes` keeps the write side out of every
  other module, MCP tools included. For an agent's own worktree request, a thread below Full access
  gets neither these commands nor the project's setup script, approved or not. The asking thread's
  modes are read when each is about to run, a thread recorded above the administrator's
  `maxRuntimeMode` is not in Full access, and neither is an asking thread that can no longer be
  read. A command that waited for another one's turn is checked again, who asked, file and
  approval, before it starts; one refused then ran nothing, so the project's `remove` does not run
  for it either.
- **Peer-link client pairing.** Only a full-access peer link may mint a one-time client pairing on
  the linked environment, and never where `f10-gateway` runs, which pairs devices itself. Upstream's
  reason, that full-access agents could mint one anyway, no longer holds now that agents run only in
  VMs. The linked side enforces this itself, and the operation stays a human-triggered RPC/HTTP route rather
  than an MCP tool. The same route mints a code that links another environment at a chosen access
  level, and the linking side's RPC requires the caller to hold that level's scopes.

### Desktop frontend selection

The [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) authorizes code and future edits to run with the desktop bridge and the existing app origin. Keep this decision outside renderer IPC, synced settings, deep links and agent tools. The desktop preference pins a canonical build folder or a development server origin and worktree public key. A URL alone cannot establish which checkout now owns a port.

The [Vite plugin](../../apps/web/vite/desktopFrontend.ts) keeps its signing key outside the served tree. The [desktop proxy](../../apps/desktop/src/electron/FrontendServer.ts) verifies fresh proofs for the connection and assets before serving them on the desktop origin. Vite hot reload notifications use the normal WebSocket, so use a trusted network. After a disconnect, the desktop keeps the override and reconnects only to the same pinned key. Once it installs the new instance, new requests reject the old one; per-request challenges already stop replayed proofs. The renderer can check whether an override is active and restore the bundled frontend. Only the native picker can select a new source.

### Reusable dev credential

Web development servers can accept a fixed `T3CODE_DEV_AUTH_TOKEN` across worktrees and ports on one
hostname (see the [development runbook](../operations/00_development.md#reusable-dev-credential)). It
grants administrative access and is ignored by desktop and non-development servers.

Each environment hashes the value into its own database record and keeps independent SQLite state,
signing keys, and revocation state. Normal credentials always take precedence: a rejected normal
credential never falls back to the reusable dev credential.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes. `filesystem:read` permits reading
any file the server's OS user can read (for example, artifacts an agent writes in a temp directory,
or a folder a worktree links in from outside it). Writes stay inside the workspace root, symlinks
included; see [`WorkspaceFileSystem.ts`](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

Signed asset URLs are bearer credentials for a single canonical file, rechecked by device/inode
identity on serve ([`AssetAccess.ts`](../../apps/server/src/assets/AssetAccess.ts)). They never
grant access to sibling files, with one exception: the URL of an HTML page opened from a workspace
also serves the files that page loads (styles, scripts, images, media, fonts and other pages) from
the page's own folder and the folders below it. It serves no hidden file, and no file that a link
in that folder points to outside it. The URL of a
file in a VM thread names the thread and the file's path and version in its guest, and is read there
on every request, never from the host. Because `filesystem:read` is checked only at mint time, an
issued URL remains valid until it expires even if the session or grant is revoked.
