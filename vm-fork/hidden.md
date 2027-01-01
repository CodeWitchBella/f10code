# Hidden from T3 Code

What F10 Code hides or drops from T3 Code because it does nothing, or misleads, for VM threads, and
could bring back. Started on 2026-12-26 and not complete: more was hidden before that. Add to it when you hide
something else.

The code behind most entries is still there; **Where** names the condition that hides it, or says what was
deleted and has to come back from upstream.

## Commit, push, pull and pull request buttons on a new thread

- **What:** Git actions of a thread that hasn't started. On web and desktop they were in the thread details, also
  for each of the project's repositories, **Pull** and **Publish repository** included. **Initialize Git** stays,
  since a VM needs a repository. In both mobile apps they were one quick action in the new thread's Git menu, whichever
  of commit, push, pull and pull request fit, under the folder's branch and status. `apps/mobile` keeps that menu with only the branch
  and the entries that wait for the first message; `apps/mobile-nitro` has none.
- **Why:** they act on the project folder, while the thread's VM works on its own copy of the branch.
- **To bring it back:** make them act on the VM's copy, or present them as the project's and not the
  thread's. Then un-skip the scenarios whose skip reason names the folder's commit and push.
- **Meanwhile:** creating a new project can still publish it. Publish an existing folder without a remote
  from a terminal (`gh repo create`), and pull there too. If publishing is missed, project settings suit
  it better than a thread, since it's done once per project.
- **Where:** `offersFolderCommits` in `apps/web/src/components/chat/ThreadDetailsPanel.tsx`. In `apps/mobile`,
  `offersGit` in `ThreadGitControls.tsx`, which `DraftThreadHeader.tsx` turns off; its Git status and actions have to come
  back from upstream. In `apps/mobile-nitro`, `useDraftGitMenu.ts` was deleted and has to come back too.

## The project folder's changes on a new thread

- **What:** the **Changes** row in the thread details of a thread that hasn't started, and the project folder's
  diff: the Diff tab and its shortcut. Web and desktop only.
- **Why:** a VM gets the folder's changes only when the user includes them, and that choice, under the
  composer, names them (`apps/web/src/components/VmBranchNotice.tsx`). The row and the diff would suggest that they always go along.
- **To bring it back:** present them as the project's and not the thread's. The Diff panel shows only
  turns for a draft, so give it the folder again too. Then un-skip
  the scenario whose skip reason names the folder's changes.
- **Where:** `offersFolderChanges` in `apps/web/src/components/chat/ThreadDetailsPanel.tsx` and
  `diffAvailable` in `apps/web/src/components/ChatView.tsx`. The mobile apps never had the diff on a new
  thread. Their count of changed files went with the Git menu's status above.

## Files before the VM has the branch

- **What:** the Files panel, "Go to file" and content search, their shortcuts on mobile, and files in the
  composer's `@` search, until a VM thread's VM has its branch checked out. They appear by themselves then, and
  stay for a VM that is stopped or hibernated. A Files tab that is already open says when it fills.
- **Why:** there are no files to show yet, and the project folder's are not the thread's.
- **To bring it back:** show the branch's files from the host's repository until the VM has them.
- **Where:** `vmThreadHasFiles` in `packages/client-runtime/src/vmAccess.ts`, from `VmState.checkingOut`,
  which `VmThreadWorkspace` sets on the server. A thread that hasn't started has no VM to ask: `filesHidden` in
  `apps/web/src/components/ChatView.tsx` and `useActiveProjectTarget.ts` cover it.

## The browser in a new thread, and F10 Code as the default browser

- **What:** a thread without a first message has no browser panel. T3 Code's macOS app can also be the default browser,
  which opens links in the open thread's browser, or in a new thread with one. F10 Code can't be chosen as one, and
  `docs/user/default-browser.md` is deleted.
- **Why:** the thread becomes a VM thread, and a tab opened before would keep the host's browser and `localhost`.
  F10 Code has no macOS app, and its Flatpak registers only its own links.
- **To bring it back:** a browser for the web outside of any thread, or a VM that starts before the first message. For the
  default browser, also register http and https in the Flatpak's desktop file, and restore the page from upstream.
- **Where:** `isUnstartedThread` in `apps/web/src/state/vmThread.ts`, and `unstarted` in
  `apps/server/src/preview/Manager.ts`, which refuses it whatever a client asks. The links are `MimeType` in
  `scripts/f10-flatpak.sh`; upstream's macOS registration is still in `scripts/build-desktop-artifact.ts`.

## Parts of the browser in a VM thread

- **What:** in a VM thread's browser tabs: profiles, history and recent pages, opening in the system
  browser or on this device, port forwarding, stopping a server, website icons, downloads, uploads, copying
  out of the page and password prompts of a site. The Nitro mobile client shows no VM tabs at all. Agents have no
  `preview_*` tools in a VM.
- **Why:** the page is the guest's. Each of these would hand it something of the host's or the user's, a way
  past the VM's network rules, or an address that means nothing outside the VM.
- **To bring it back:** decide it for each, as a new grant to a hostile page. The Nitro client needs
  the stream over encrypted connections and the VM's servers first, as `apps/mobile` has them.
- **Where:** `session.vm` in the clients, and `VmBrowsers.ts`, `ServerBrowser.ts` and `Manager.ts` in
  `apps/server/src/preview`, which refuse them whatever a client asks. `apps/mobile-nitro/src/state/preview.ts` drops
  the tabs.

## Importing browser sessions

- **What:** copying signed-in cookies from Chrome, Firefox and other browsers into the built-in browser's profiles.
  `docs/user/browser-import.md` is deleted.
- **Why:** the Flatpak's sandbox can't read other apps' profiles or their keys, and tabs in VM threads have no profiles.
- **To bring it back:** profiles for VM tabs first, then a way past the sandbox that the user grants. Restore the page from
  upstream.
- **Where:** `sandboxed` in `apps/desktop/src/preview/BrowserImport/BrowserImport.ts`, and `offersBrowserImport` in
  `apps/web/src/components/settings/browserImportWizard.logic.ts`.

## Visuals and players for guests

- **What:** on a guest link's page, the agent's HTML visuals show as a line of text, and videos and audio can only
  be downloaded.
- **Why:** the page has no address on the owner's computer to load from, only the encrypted connection. A visual
  must be isolated and offline. The hosted page's content security policy allows no frame that is both, since a frame from a
  blob URL or `srcdoc` inherits the policy, and a sandboxed frame bypasses the Service Worker.
- **To bring it back:** for visuals, a frame page on the web app's host, sandboxed by its own response headers, that takes the HTML by message.
  The server needs a guest route for the HTML again, limited to visuals of the shared thread.
  For players, a full blob of the file, or a Service Worker the guest page may use.
- **Where:** `renderHtmlRender` in `apps/web/src/components/guest/GuestPage.tsx`, and `playable` in
  `apps/web/src/components/chat/TimelineUserMessageRow.tsx`. The server still serves videos
  and audio to guests.

## Open in, in the Flatpak

- **What:** opening files and folders of this computer in an editor or the file manager, when the server is the
  Flatpak's own.
- **Why:** from the sandbox only the desktop portal can open them. The portal is on the session bus, which the
  gateway's fence keeps the server off. Kernels before 7.1, such as Ubuntu 26.04's, can't enforce that:
  there the server reaches the portal (checked 2026-12-29), so the buttons may show. Nobody has clicked one.
- **To bring it back:** the desktop app's main process asks the portal for the server, and checks each path
  first, since the server isn't trusted with the user's session.
- **Where:** `isPortalReachable` in `apps/server/src/process/portalLauncher.ts`.

## Telemetry levels and client error reports

- **What:** T3 Code's **Off**, **Minimal** and **Full** levels in Settings, its notice on the Welcome page, the clients'
  error reports, and the client details (surface, device, a hashed device ID) on the connection's address.
- **Why:** F10 Code sends no usage data and no crash reports, so there is no level to choose.
- **To bring it back:** a server that receives the events, and the user's consent. Then set its address, and restore
  `TelemetrySettings.tsx` and `clientErrorReporting.ts` from upstream, with the call in `apps/web/src/appInit.tsx`.
- **Where:** `ingestHost` is empty in `apps/server/src/telemetry/AnalyticsService.ts`, which locks the level to off.
  `AnalyticsDevice` in `packages/client-runtime/src/platform/capabilities.ts` is off by default.

## A worktree prepared while typing

- **What:** T3 Code's **Fast worktree checkout** prepares a new thread's worktree on Windows and Linux while the first
  message is being typed. Its switch in the Labs settings still shows, but does nothing for VM threads.
- **Why:** threads run in VMs, so it would check out a copy on the host that no thread uses.
- **To bring it back:** start the VM and its checkout while typing instead.
- **Where:** the server doesn't announce `createWorktreeAhead` (`apps/server/src/environment/ServerEnvironment.ts`), and
  the clients don't ask for it.

## Access switches for all environments

- **What:** in **Settings → Sharing & access**, the switches that change every environment at once: device approval, the
  managed tunnel, the preview tunnel, sending agent activity to phones, and holding webhooks while an environment is offline.
- **Why:** all but the preview tunnel's need T3 Code's servers. The preview tunnel has its switch on each environment's own page.
- **To bring it back:** only the preview tunnel's makes sense: add its row to `AccessSettingsSection`, with
  `packages/client-runtime/src/accessSettings.ts` from upstream.
- **Where:** removed from `AccessSettingsSection` in `apps/web/src/components/settings`, and from the access pages of both mobile apps.

## Rate T3 Code

- **What:** the rows in both mobile apps' settings that open the store to rate the app.
- **Why:** they rate T3 Code, not F10 Code.
- **To bring it back:** point them at F10 Code's own listing once it's public.
- **Where:** removed from the settings screens of `apps/mobile` and `apps/mobile-nitro`.

## Wrapped

- **What:** T3 Code's year in review: the gift in the sidebar, the card on **Usage** in the mobile apps, **Open Wrapped 2026** in
  the command palette, `/wrapped` in the composer, and the page's address and link.
- **Why:** its ranking compares with T3 Code's users, which our renaming would call F10 Code's. The start page and the
  card people share carry T3's logo. It counts only prompts from before 2026-12-22, so a new user has no year to see.
- **To bring it back:** F10 Code's own logo, no ranking (F10 Code collects no usage data to rank with) or one that says it
  is T3 Code's, and a new year's dates. Take upstream's fixes first, generate the mobile bundle again, and restore its section in
  `docs/user/usage.md`.
- **Where:** `OFFERS_WRAPPED` in `packages/shared/src/distribution.ts`, which every client checks.

## What Codex can't do in a VM

- **What:** the access levels other than **Full access**, `/feedback`, image generation, apps connected to ChatGPT, the Sound
  plugin, the Chrome extension, and the user's own `config.toml`, `AGENTS.md`, skills and plugins.
- **Why:** the VM replaces Codex's sandbox, which the other levels need. The rest needs requests that the proxy
  refuses, since the user's login could do more with them, or files of the user's that the guest doesn't get.
- **To bring it back:** for the levels, Codex's own sandbox inside the guest. For image generation, one more exact path in
  `codexRoute.ts`. For the configuration, a read-only copy as Claude's (`claudeUserConfig.ts`).
- **Where:** `codexSnapshotInVm` in `apps/server/src/provider/Drivers/CodexVmHost.ts` and
  `packages/vm-firecracker/src/codexRoute.ts`.

## Changing the agent of a thread

- **What:** from its first message, a thread with a VM can't change between Claude, Codex and OpenCode. Another instance of the
  same agent works, unless other threads work in the same VM.
- **Why:** the VM has one agent's program, transcripts and login route, and the threads that share it use one instance's
  credentials.
- **To bring it back:** each agent's drive in the VM, each one's route in the proxy by instance, a login VM beside it for OpenCode, and
  the handoff text upstream uses.
- **Where:** `vmProviderSwitchRefusal` in `apps/server/src/vm/VmProviderSwitch.ts`, which the orchestrator asks, and
  `packages/client-runtime/src/vmProviders.ts` for the clients.

## Tools for the host's text generation

- **What:** Codex writes commit messages, pull request texts and transcript cleanup without tools or web search, whatever
  the instance's launch arguments turn on. Some models still see `apply_patch`, which can't write.
- **Why:** the prompt holds text that a VM's agent wrote, and the host's Codex can read every file of the user.
- **To bring it back:** run it in a VM.
- **Where:** `CODEX_NO_TOOLS_ARGS` in `apps/server/src/textGeneration/CodexTextGeneration.ts`.

## ACP agents other than OpenCode

- **What:** the ACP Registry's search offers only OpenCode, in the version F10 Code has a checksum for. Another agent of the registry, or
  a command of the user's own, can't be used and says so in its status.
- **Why:** each agent needs its sign-in kept from the thread's code and its own tools turned off, which takes a recipe for
  that agent. T3 Code runs the registry's packages on the host.
- **To bring one back:** a recipe for its login VM and a proof of it, see "Login VMs" in `docs/internals/18_vm-threads.md`.
- **Where:** the catalog in `apps/server/src/orchestration-v2/Adapters/AcpVmRegistry.ts`.

## Settings of ACP agents, and the built-in OpenCode

- **What:** for an ACP agent, **Set up manually** (a command of the user's own), **Executable override**, **Distribution**, **Sign-in method**, the
  agent's arguments and environment variables. OpenCode's sign-ins that aren't in `OPENCODE_SIGN_INS`: its own account, Zen keys, Claude
  subscriptions, Google's AI plan, GitHub Enterprise and other servers. And T3 Code's built-in OpenCode, which runs the user's own
  installation: it isn't offered beside the one of the registry, and one in the settings is unavailable.
- **Why:** the login VM runs one fixed command of a checked program, and nothing in the settings may choose another. The accounts can bring
  settings that run code beside the sign-in, or are for the company's own programs. Two OpenCodes, one of which never works, mislead.
- **To bring it back:** each setting needs a reason why it can't start a program in the login VM. An account needs a look at what it brings, and its hosts.
  The built-in OpenCode needs an adapter for VMs of its own.
- **Where:** `VM_ACP_AGENTS` and `isVmAcpAgent` in `packages/contracts/src/vm.ts`, the forms that ask it in
  `packages/client-runtime/src/vmProviders.ts` and `newProvider.ts`, and `AcpVmOpenCodeSignIn.ts` in
  `apps/server/src/orchestration-v2/Adapters`.

## Triage

- **What:** **Triage an issue** in the command palette of every client, and `t3 triage`: an agent that reads the local logs and drafts an
  issue.
- **Why:** reports would go to T3 Code, and an agent in a VM can't look at the server. Dropped for good, not waiting for a fix.
- **To bring it back:** F10 Code's own repository for the issues, and a VM's agent with a copy of the logs that the user has seen.
- **Where:** the capability in `apps/server/src/environment/ServerEnvironment.ts` and `apps/server/src/triage/TriageService.ts`. The command and its
  docs page are deleted.

## Home Screen widgets made by agents

- **What:** the widgets an agent makes for a phone's home screen. `docs/user/home-screen-widgets.md` is deleted. The
  Android app's own subscription usage widget stays.
- **Why:** agents in VMs don't have the widget tools, and no released app can place such a widget: only
  `apps/mobile-nitro` can, which isn't released.
- **To bring it back:** give VM agents the tools and release an app that can place widgets. Restore the page from upstream.
- **Where:** `VM_THREAD_TOOLS` in `packages/contracts/src/vm.ts`, and `ThreadHomeWidgetUnsupported` in
  `apps/mobile/src/features/threads/ThreadFeed.tsx`.

## Devices

- **What:** iOS Simulators, Android Emulators and phones in the right panel, and the agent's tools for them. The panel is disabled in VM
  threads. **Settings → Devices** still shows. `docs/user/devices.md` is deleted.
- **Why:** devices run on the server's computer or one it reaches over SSH, outside the VM.
- **To bring it back:** a route from the thread's VM to one device, allowed for each thread. Restore the page from upstream.
- **Where:** `deviceAvailable` in `apps/web/src/components/ChatView.tsx`.

## Outside agents over MCP

- **What:** connecting Claude Code, Codex, ChatGPT or another MCP client to an environment, and its **MCP URL** in Settings.
  `docs/user/outside-agents.md` keeps only the `t3 thread` scripts.
- **Why:** a released server opens no port for it, and the encrypted connection doesn't carry MCP.
- **To bring it back:** a way to `/mcp` through the gateway, or a local socket for agents on the same computer. Restore the
  page's MCP half from upstream.
- **Where:** `isGatewayAccess` in `apps/web/src/components/settings/ConnectionsSettings.tsx` hides the address.
