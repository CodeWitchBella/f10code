# Remote access review after rebasing the fork

You review the rebased branch for ways around the gateway: ways an unpaired party could reach the environment, a device could
do more than its scopes, or Node could grant itself or others access. The review is read-only: you change no files and start no servers.

Threat model (settled): Node is a large body of upstream code in a trust grey zone. `f10-gateway` decides who gets in. The fence
protects against Node's bugs, not a determined attacker with Node's user. Report what weakens this; don't redesign it.

Your brief gives the worktree and four refs: `OLD_BASE` (upstream before), `NEW_BASE` (the upstream release now), `RESHAPED` (the fork before the
rebase, one commit per area) and `HEAD`. Read first: `docs/internals/05_remote.md` (encrypted route, HTTP
channel, accepted gaps), `04_environment-auth.md`, and `DECISIONS-phase6.md` and `DECISIONS-phase7.md` in `~/Documents/f10-spec/f10-e2e`; later rounds win and
their accepted gaps are not findings.

## A. Upstream drift: `git diff OLD_BASE NEW_BASE`

Find every hit, then check how `HEAD` handles it.

- **Listeners.** Anything new that binds TCP, UDP or a socket (`listen(`, `createServer`, `NodeHttpServer`, a spawned tool with a
  port) in `apps/server`, `apps/desktop`, provider packages. Under a packaged gateway Node's own server has no TCP port, only
  the host CLI's Unix socket, and code that needs `address.port` or `config.port` breaks there; in the Flatpak it can bind port 0 only. A fixed or all-interfaces port is a finding, also when the fence happens to stop it (it's broken).
- **Direct access.** `--host`, LAN, Tailscale Serve, tunnel or "expose" settings and CLI flags that skip `gatewayEntry.ts`'s clamp, and
  startup paths that serve without a gateway on packaged installs.
- **HTTP routes.** Compare the routes of both refs. The RTC channel admits only `ALLOWED_PATHS`/`ALLOWED_PREFIXES` in
  `apps/server/src/rtc/RtcHttpServer.ts`. A new route under an allowed **prefix** is reachable at once: check its scope check, that it
  mints no credential, and that it isn't an outside-caller route. A route a client now needs that isn't allowed is broken over RTC.
  Check routes that read `request.source`, peer address, host or cookies: a channel request is remote and has host `rtc.invalid`.
- **RPCs.** Every new method has the right scope in `apps/server/src/auth/RpcAuthorization.ts` (its type forces an entry, not a correct one;
  `null` needs a reason) and, for mutations, in `CLIENT_GUARDED_RPC_SCOPES`.
- **Scopes.** `AuthEnvironmentScope`/`AuthGrantScope`/legacy lists against `nix/f10-rtc-native/gateway/src/scopes.rs`
  (`scopes.parity.test.ts`), including what a new scope means for already paired devices and the desktop's window role.
- **Credentials.** New tokens, tickets, sessions, pairing or device-approval paths in Node. Node may revoke; it never grants,
  restores or widens a gateway device (`GatewaySessions.ts`, `EnvironmentAuth.ts`).
- **Gateway environment.** New environment variables, inherited descriptors, sockets or state paths of the server or its children.
  Nothing passes the parent fd, admin token or gateway state path on.
- **Trusted readers.** New files, caches, settings, IPC messages or commands that a trusted process (Electron main and preload, the
  gateway, the VM broker, the launcher, the installers) reads, runs or follows and that fenced Node can write. In the
  Flatpak that is nearly all of `~/.var/app/<id>` except `gateway/` and `config/f10code`. `phase7-research/*-trusted-readers*.md` in the same folder lists the known ones.
- **Desktop window.** New origins, schemes, Chromium switches, permission grants, frames, webviews, `corsEnabled`, and content served on
  the app's own origin; the Service Worker (`f10-sw.js`) and its navigation allowlist.
- **Phoning home.** New hosts contacted by server, desktop, web or mobile: telemetry, update feeds, `*.t3.codes`, Clerk, CDN or font
  fetches, app store links. F10's feed, ntfy and STUN are the only services of its own.
- **Connect coming back.** Run `node .agents/skills/rebase/connect-leftovers.mjs OLD_BASE RESHAPED`. Account for each entry in its MUST
  lists and for each file in its READ lists: removed, or harmless and why.
- **Clients.** New connection types, direct-HTTP assumptions, `fetch` of an environment URL outside the RTC executor, downgrade or
  fallback to a direct route, pairing parsers (`remote.ts`) that accept RTC links elsewhere.

## B. Conflict resolutions

Your brief names a folder with one range-diff per commit (`range-diffs.sh` makes it). Read those of the contracts, server, web, mobile,
desktop and scripts commits for auth, connection, gateway, RTC and desktop files. Find dropped or weakened checks, allowlists that grew, gateway branches that
now fail open, tests removed. Account for every line `node .agents/skills/rebase/missing-lines.mjs OLD_BASE RESHAPED` prints in those files.

## C. Pins

If str0m, dimpl, aws-lc-rs, rustls, `@hpke/core`, landlock or pasta moved, check DTLS 1.3 only, fingerprint verification, the peer
constructor in `core/src/config.rs` and the fence's rules against the new versions' behaviour.

## Report

Write one finding per problem to the file you were given: file:line in `HEAD`, the rule it breaks (doc section or decision round), who can reach it and how, the
smallest fix, **confirmed** or **plausible**. End with a table of every category and what you searched, also where nothing was found.
Mark separately what is a product question (a new upstream feature that can't work behind the gateway). Reply with the finding count and the worst finding, under 200 words.
