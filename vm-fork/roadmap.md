# VM threads roadmap

Open work for [VM threads](../docs/internals/18_vm-threads.md) on this fork. Remove an item when it ships; the
commit records how. What F10 hides from T3 Code and could bring back is in [hidden.md](hidden.md).

## Next, in order

The cut is **ready to announce, part 2**. Agreed on 2026-12-29.

1. **`vm:prove` before each nightly.** If a check fails, nothing is published. x64 only: GitHub's ARM runners
   have no KVM.
2. **Download-only hosts on the network allowlist.** Threads and setup need package registries, but
   some take publishes on the same host (`registry.npmjs.org`), so allowing one lets anything in the VM
   publish the project's source. For a host marked download only, the proxy allows just `GET` and
   `HEAD`. That means intercepting its TLS, which the proxy does today only to add a credential. A
   `GET` can still carry data out in its URL.
3. **Small fixes:** the gateway's rough edges, and the leftovers of the last two cuts, all listed below.
4. **Checks on real installs:** the packaged desktop app and Flatpak, also on Ubuntu, with a real Claude
   turn, a VM preview and guest links.
5. **Android links on the marketing site** point to F10's app once its first Stable APK is out.

## Later

- **Agents can control a VM thread's preview.** Previews are for the user only; this lets the thread's
  agent open, read and click in one.
- **More providers.** ACP providers and Codex, which needs one app-server per VM. Codex may be the easier
  first: one login for the proxy to add, where each ACP agent has its own.
- **Machine linking is off** until it works over WebRTC (`MachineLinking` in
  `apps/server/src/machineLinking.ts`). Before turning it on, settle VM launches on a linked
  machine: MCP refuses them (`McpToolAccess.routed`), because a peer that predates VM threads would
  start a host worktree, and allowing them needs a peer capability check.
- **Untested surfaces.** The packaged desktop app. In the Flatpak, what the sandbox work's manual
  checks (its ticket 23) still have to prove: Ubuntu, a real Claude turn, the actual **Open in**
  opens, and the X11 refusal.
- **Topology.** VM hosts other than the server's machine; the host-to-guest transport already sits
  behind `VmRuntime`.
- **Local devices for the sandboxed Flatpak.** The Device panel's local host (adb, emulators) is
  hidden there, since its tools aren't in the sandbox; investigate a way to reach them.
- **Open in external terminal**, on every build. No portal or URL scheme opens one, so in the
  Flatpak it would be a broker operation that takes only a path, with the terminal
  (`xdg-terminal-exec` or host config) chosen on the host. The same shape could open a path in a
  terminal editor, if those start to matter.
- **Gateway rough edges from the phase-6 proof** (spec `phase6-proof/`):
  - A home path long enough to overflow the admin socket's path stops the gateway, and the error
    page says to get a different version.
  - Devices paired from a CLI link show type `cli`, and the list shows the link's label rather than
    the name typed in Add environment.
  - The phone's Rename dialog shows a trash icon; a link made on the phone has no QR code and
    expires in 5 minutes.
  - Every dial opens new ntfy topics, so a retry loop or several devices behind one IP can hit
    ntfy's per-IP topic limit.
  - When SELinux stops pasta writing its PID file, Node's start fails with only "Broken pipe".
- **The user's stdio MCP servers in the Flatpak.** They run on the server's side, not in the guest
  (`ClaudeVm.ts`), and their commands (`npx`, `uvx`, `docker`, …) aren't in the sandbox, so they
  don't start there. Likely fixable by running them in the sandbox.
- **EPUB over an encrypted connection without serving HTML or scripts over the channel.** Mobile
  opens EPUBs on RTC routes by serving the web reader page, a sandbox shim and flat `/assets/*`
  build files through a render grant. Investigate a reader bundled in the app, so only the book
  crosses the channel.

## To look at later

Candidates not yet decided on: each needs a yes before it moves to a section above, or a no to drop
it. These came from the v0.1.16 rebase's isolation review and checks (2026-12-12).

- **Choose how long a guest link lasts.** Fixed at 24 hours. Asked for on 2026-12-28.
- **Say that a device's clock is wrong.** An encrypted connection fails when the device's clock is hours
  off, and nothing tells the user why. Found 2026-12-29.
- **HTML visuals for guests.** The guest page shows a line of text instead; [hidden.md](hidden.md) says what
  it takes.
- **A smaller guest page.** It loads 6.25 MB of scripts, since the timeline it shares with the app pulls in the
  app's connection code.
- **Smaller host reads.** The skill scan's cwd and the turn-start reservation lock key use the host
  project root for VM threads; they read and lock only.
- **Check failures that also fail on upstream v0.1.16:** `vp run check:changed`'s unused-patches step
  (an `apps/docs` peer dependency, `@astrojs/markdown-satteri`), the `HandoffGit.test.ts` and
  `GitManager.test.ts` submodule tests on this host's git 2.56, and
  `VoiceSettingsPanel.browser.test.tsx`, which times out under load but passes alone.
- **Agent HTML can't `fetch()` its own files**, over direct HTTP or an encrypted connection (tags
  such as script, link and img work). Allow it once a safe CORS path exists, e.g. the server sending
  `Access-Control-Allow-Origin: null` on HTML-grant assets, for direct HTTP and `f10render` alike.
- **Device-hub WebRTC streams over an encrypted connection.** Hosts that stream only over WebRTC
  show the "not available over this connection" label, since their media needs a network path to
  the host. Carrying the hub's WebRTC signaling over the encrypted channel would lift it; it needs
  its own security review first.
- **Relative files 404 in an HTML preview opened from a draft thread** (CSS, images, scripts), over
  direct HTTP too: the absolute path gets a single-file asset token, so sibling files aren't served.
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

- **MCP apps in the Linux releases.** They don't show there today: the desktop app and paired devices
  use the encrypted connection, which doesn't carry them. Asked for on 2026-12-24.

- **Leftovers of the ready-to-announce cut** (2026-12-25):
  - After removing an environment, Android stays on a nearly empty "no longer saved" page.
  - A refused pairing link on the web also shows the hint "If the environment already accepted this
    link…", which doesn't apply.
  - File links in a VM thread's side chat are copy-only, since the Files panel belongs to its parent.
  - `mobile:metrics` and `mobile-behavior` with a release build can't pair, as those pair directly.

- **Named access presets** for VM threads, like the environments in Claude Code's cloud, on top of
  project defaults and per-thread changes.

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
