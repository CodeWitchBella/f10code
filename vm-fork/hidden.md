# Hidden from T3 Code

What F10 Code hides or drops from T3 Code because it does nothing, or misleads, for VM threads, and
could bring back. Started on 2026-12-26 and not complete: more was hidden before that. Add to it when you hide
something else.

The code behind each entry is still there; **Where** names the condition that hides it.

## Commit, push, pull and pull request buttons on a new thread

- **What:** Git actions in the thread details of a thread that hasn't started, on web and desktop, also
  for each of the project's repositories. That includes **Pull** and **Publish repository**. **Initialize Git** stays,
  since a VM needs a repository.
- **Why:** they act on the project folder, while the thread's VM works on its own copy of the branch.
- **To bring it back:** make them act on the VM's copy, or present them as the project's and not the
  thread's. Then un-skip the scenarios whose skip reason names the folder's commit and push.
- **Meanwhile:** creating a new project can still publish it. Publish an existing folder without a remote
  from a terminal (`gh repo create`), and pull there too. If publishing is missed, project settings suit
  it better than a thread, since it's done once per project.
- **Where:** `offersFolderCommits` in `apps/web/src/components/chat/ThreadDetailsPanel.tsx`. The mobile
  apps never had these buttons on a new thread.

## The project folder's changes on a new thread

- **What:** the **Changes** row in the thread details of a thread that hasn't started, and the project folder's
  diff: the Diff tab and its shortcut. Web and desktop only.
- **Why:** a VM gets the folder's changes only when the user includes them, and that choice, under the
  composer, names them (`VmBranchNotice.tsx`). The row and the diff would suggest that they always go along.
- **To bring it back:** present them as the project's and not the thread's. The Diff panel shows only
  turns for a draft, so give it the folder again too. Then un-skip
  the scenario whose skip reason names the folder's changes.
- **Where:** `offersFolderChanges` in `apps/web/src/components/chat/ThreadDetailsPanel.tsx` and
  `diffAvailable` in `apps/web/src/components/ChatView.tsx`. The mobile apps never had this on a new
  thread.

## Project scripts that run by themselves

- **What:** the action editor's "Run automatically on worktree creation", "Wait for it to finish before
  the agent starts" and "Run in the thread's worktree when the thread settles", with their badges and the
  "(setup)" and "(on settle)" in menus. Saving an action keeps the values it has.
- **Why:** they run in a thread's worktree on the host. No new thread has one, and old threads that ran
  on the host can only be read.
- **To bring it back:** run them in the thread's VM, once its branch is checked out and when it
  settles.
- **Where:** `THREADS_RUN_PROJECT_SCRIPTS` in `packages/shared/src/projectScripts.ts`.

## Files before the VM has the branch

- **What:** the Files panel, "Go to file" and content search, their shortcuts on mobile, and files in the
  composer's `@` search, until a VM thread's VM has its branch checked out. They appear by themselves then, and
  stay for a VM that is stopped or hibernated. A Files tab that is already open says when it fills.
- **Why:** there are no files to show yet, and the project folder's are not the thread's.
- **To bring it back:** show the branch's files from the host's repository until the VM has them.
- **Where:** `vmThreadHasFiles` in `packages/client-runtime/src/vmAccess.ts`, from `VmState.checkingOut`,
  which `VmThreadWorkspace` sets on the server. A thread that hasn't started has no VM to ask: `filesHidden` in
  `apps/web/src/components/ChatView.tsx` and `useActiveProjectTarget.ts` cover it.

## The browser in a new thread

- **What:** a thread without a first message has no browser panel, so links opened with the desktop app as the default
  browser (macOS) no longer get a new thread with a browser.
- **Why:** the thread becomes a VM thread, and a tab opened before would keep the host's browser and `localhost`.
- **To bring it back:** a browser for the web outside of any thread, or a VM that starts before the first message.
- **Where:** `isUnstartedThread` in `apps/web/src/state/vmThread.ts`, and `unstarted` in
  `apps/server/src/preview/Manager.ts`, which refuses it whatever a client asks.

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
