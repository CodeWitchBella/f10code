# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how.

## Next, in order

1. **More MCP for VM threads**, each only once it can be scoped correctly: creating threads in the
   same VM or a new VM (children inherit isolation), read-only access to other threads and projects,
   forge tools through a policy, `html_preview` and `html_render`, `request_secret`, `t3_feedback`.

## Later

- **A VM can boot before its instance's version is known.** A VM that boots before its instance's
  first version check after a server start runs the SDK's pin.

- **VM launches are local only.** MCP refuses a VM request bound for a linked environment
  (`McpToolAccess.routed`), because a peer that predates VM threads would start a host worktree.
  Allowing it needs a peer capability check.
- **Untested surfaces.** The packaged desktop app. In the Flatpak, what the sandbox work's manual
  checks (its ticket 23) still have to prove: Ubuntu, a real Claude turn, the actual **Open in**
  opens, and the X11 refusal.
- **A VM turn's diff includes what it pulled.** Host turns leave out files a pull or merge
  brought in (`listAuthoredPaths`); VM turns count every change in `/workspace` as the turn's own.
- **Let VM threads push to other branches.** A push from the VM can only update the thread's own
  branch; drop that limit. Settle first what a push to the project folder's branch may do, since that
  branch decides the VM setup script, and what may reach `origin` and its CI. `SECURITY.md` and the
  user docs promise the limit today, and `vm:prove` checks it.
- **Previews and dev-server detection** for VM threads, through the exec seam.
- **File links in a VM thread's chat** don't open; the Files panel, which reads the guest, could
  take them. Its files are also read-only and text-only there.
- **Starting a VM thread from uncommitted local changes.** **VM on current checkout** covers
  committed work only.
- **HTML renders in a temporary VM.** The browser behind `html_preview` runs on the server's machine with
  no network. In a short-lived VM of its own it could get the same network allowlist as VM threads.
  The chat shows the page without network either way.
- **More providers.** ACP providers first (shared runtime), then Codex, which needs one app-server
  per VM.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **CI.** `vm:prove` in CI on KVM-capable runners.
- **aarch64 desktop app.** Servers and VM threads run on ARM64 Linux; the Flatpak is x86-64 only. It
  needs an arm64 Electron build, the arm64 VM binaries in its manifest (`only-arches`), and
  `f10-flatpak.sh publish` keeping ARM64 refs instead of dropping them.
- **Local devices for the sandboxed Flatpak.** The Device panel's local host (adb, emulators) is
  hidden there, since its tools aren't in the sandbox; investigate a way to reach them.
- **Open in external terminal**, on every build. No portal or URL scheme opens one, so in the
  Flatpak it would be a broker operation that takes only a path, with the terminal
  (`xdg-terminal-exec` or host config) chosen on the host. The same shape could open a path in a
  terminal editor, if those start to matter.
- **Keep-awake in the Flatpak.** `KeepAwake.ts` runs `systemd-inhibit`, which isn't in the
  sandbox, so the spawn fails and the machine can sleep mid-turn. Use the portal's
  `org.freedesktop.portal.Inhibit` (suspend) there instead.
- **Gateway rough edges from the phase-6 proof** (spec `phase6-proof/`):
  - A home path long enough to overflow the admin socket's path stops the gateway, and the error
    page says to get a different version.
  - A second app copy that can't take the Electron profile hangs on the splash without saying why,
    and each such launch pairs a stale device.
  - Devices paired from a CLI link show type `cli`, and the list shows the link's label rather than
    the name typed in Add environment.
  - On a fresh server the phone is told to turn off "VM threads only" in Settings, which mobile
    doesn't have; the error has no action.
  - The phone's Rename dialog shows a trash icon; a link made on the phone has no QR code and
    expires in 5 minutes.
  - Every dial opens new ntfy topics, so a retry loop or several devices behind one IP can hit
    ntfy's per-IP topic limit.
  - With passt missing, `f10 service install` says "Service updated" while the unit crash-loops;
    the reason is only in the journal.
  - When SELinux stops pasta writing its PID file, Node's start fails with only "Broken pipe".
- **Spellchecker dictionary from Google.** Chromium downloads the dictionary from
  `redirector.gvt1.com` (`setSpellCheckerLanguages` in `DesktopWindow.ts` and `BrowserSession.ts`),
  also in the Flatpak. Serve it ourselves, ship it in the app, or turn spellcheck off.
- **The user's stdio MCP servers in the Flatpak.** They run on the server's side, not in the guest
  (`ClaudeVm.ts`), and their commands (`npx`, `uvx`, `docker`, …) aren't in the sandbox, so they
  don't start there. Likely fixable by running them in the sandbox.
- **A public URL setting for guest links.** Guest links need a public hostname, which T3 Connect
  provided and this fork dropped. A server setting for this server's public URL
  would feed the existing `GuestShareHost` reference (`GuestShareService.ts`).
- **Licence notices for Nix-built host binaries.** Firecracker, jailer, bwrap, the guest kernel
  (GPL-2.0, with a source offer) and the `f10-vm-launch` crates ship without notices; the
  `gateway` bundle and its `f10-gateway-notices` flake check are the pattern.
- **EPUB over an encrypted connection without serving HTML or scripts over the channel.** Mobile
  opens EPUBs on RTC routes by serving the web reader page, a sandbox shim and flat `/assets/*`
  build files through a render grant. Investigate a reader bundled in the app, so only the book
  crosses the channel.

## To look at later

Candidates not yet decided on: each needs a yes before it moves to a section above, or a no to drop
it. These came from the v0.1.16 rebase's isolation review and checks (2026-12-12).

- **Gate scripts on VM tasks.** A VM task's gate script is refused at run time, so the task never
  runs on schedule and each run records the refusal. The task editor should hide or warn on the
  field for VM tasks.
- **Copy reference on a VM draft.** The command palette checks the server thread, so a VM draft
  that isn't a server thread yet still copies the host project root.
- **Guest share media** (`GuestShareService.media`) serves host image paths named in a shared
  reply's markdown, so a VM agent could name a host file for a guest-link viewer. Refuse media for
  VM threads, as `AssetAccess` does.
- **Terminal links in a VM terminal** resolve and open against the host project root, with paths
  the guest's output picks.
- **Markdown file links** in a VM thread's chat: native drag and **Copy path** resolve host files;
  on macOS and Windows a drag hands the real host file to the OS.
- **Rollback opens a session without `awaitProviderCheck: true`** (`CheckpointRollbackService`).
- **Smaller host reads.** The skill scan's cwd and the turn-start reservation lock key use the host
  project root for VM threads; they read and lock only.
- **`f10 uninstall` misses launchers.** `cli/uninstall.ts` looks for launchers named `t3`, so it
  doesn't find `f10` ones.
- **Check failures that also fail on upstream v0.1.16:** `vp run check:changed`'s unused-patches step
  (an `apps/docs` peer dependency, `@astrojs/markdown-satteri`), the `HandoffGit.test.ts` and
  `GitManager.test.ts` submodule tests on this host's git 2.56, and
  `VoiceSettingsPanel.browser.test.tsx`, which times out under load but passes alone.
- **Re-pairing an RTC device ("Replace") leaves its old session authorized.** Have the replacement
  pair-offer carry the old kid with an old-key signature so the host revokes it.
- **`f10 pair --rtc` links take 8–14 s to pair** (10 s reconcile timer). Have the CLI nudge the
  running server, or shorten the timer while a CLI link is open.
- **Agent HTML can't `fetch()` its own files**, over direct HTTP or an encrypted connection (tags
  such as script, link and img work). Allow it once a safe CORS path exists, e.g. the server sending
  `Access-Control-Allow-Origin: null` on HTML-grant assets, for direct HTTP and `f10render` alike.
- **Device-hub WebRTC streams over an encrypted connection.** Hosts that stream only over WebRTC
  show the "not available over this connection" label, since their media needs a network path to
  the host. Carrying the hub's WebRTC signaling over the encrypted channel would lift it; it needs
  its own security review first.
- **Speech-model downloads fail** for Piper, Parakeet and the transcript-cleanup model: Hugging Face
  now redirects downloads to its CDN and the server refuses redirects ("unexpected redirect").
- **Settings → Voice shows no error when Parakeet's download fails**; the row stays "Not
  downloaded" (Piper's row does show one).
- **Relative files 404 in an HTML preview opened from a draft thread** (CSS, images, scripts), over
  direct HTTP too: the absolute path gets a single-file asset token, so sibling files aren't served.
- **Cookie pairing prints a token in a custom-scheme app link.** `f10 pair` and startup access print
  `f10code://pair?pairingUrl=…` with the pairing token (`apps/server/src/cli/pair.ts`,
  `startupAccess.ts`); any phone app registering `f10code` can intercept it and pair as a device.
  RTC links never use custom schemes. Found in the phase-5 attack pass (2026-12-19).
- **Upstream mobile app links while F10's isn't published.** The web/desktop Settings "Mobile app"
  row (`apps/web/src/components/settings/MobileAppSettingsRow.tsx`) and the marketing site
  (`apps/marketing/src/lib/site.ts`) still show upstream T3 Code's App Store/Google Play QR codes and
  links. Found in the phase-5 docs review (2026-12-19).
- **Run Git in a VM instead of on the host.** Status, diffs, checkpoints, commits, fetches and pushes
  run host Git on project folders that a VM thread's push can change, so every Git feature that runs
  a program (hooks, included config, filters, `core.fsmonitor`) has to be closed one by one. Git in a
  VM would close them together, and a project's hooks could run again for commits made in the app.
  To work out: which VM does it for projects without a running thread, speed on large repositories,
  and how to give it the user's own files, Git identity, signing keys and remote logins. Asked for on
  2026-12-22.

- **Open VM in Zed in the Flatpak and the `.deb`.** Off there: the gateway's fence needs a port in the
  gateway for it. Zed's source also suggests that the machine it connects to can start programs on the
  user's own computer (a project's MCP servers run locally, and the remote side can mark a folder as
  trusted). Nobody has tried that. Settle it first, or wait for Zed to change it.

- **MCP apps and visuals in the Linux releases.** Neither shows there today: the desktop app and
  paired devices use the encrypted connection, which doesn't carry MCP apps, and agents in VM threads
  have no tool for visuals. To work out: carrying apps over that connection, and drawing visuals in a
  secondary, temporary VM so the VM network allowlist applies to them too. Asked for on 2026-12-24.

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
