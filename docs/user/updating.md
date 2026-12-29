# Updating T3 Code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

Servers running as a T3 Code background service download new versions on their current track in advance, but run nothing from them until you ask for the update. Nightly builds can download several times a day. The desktop app and servers installed with apt download nothing in advance. Choose when to update, since restarting can interrupt work.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Switch between Stable and Nightly

In the desktop app, change **Settings → About → Update track** to switch connected machines together. The Flatpak can't switch this way: [install its other branch](./flatpak.md#install).

- Nightly and Stable are the same builds: Stable gets each one about a week later. So leaving Nightly, a background service usually has nothing older to install. Run `f10 update --channel stable` on that host: it follows Stable from then on and stays on its version until Stable passes it. Add `--allow-downgrade` to go back at once.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet. macOS desktop apps must switch on that Mac.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older T3 Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments** (desktop hosts relaunch automatically).        |
| Installed `t3` CLI                  | Run `t3 update <version>` on the host (then `t3 service restart` if you declined the restart prompt). |
| Ubuntu (apt)                        | Update with apt, then run `f10 service restart` ([Ubuntu](./install.md#ubuntu)).                      |

Each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update providers

Open **Settings → Providers** and click **Update now** on individual providers or **Update all** across connected environments. Running chats keep using their current CLI until they end; new sessions and model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile.

The Android app downloads its own updates when it starts and when you come back to it after a while. An update installs the next time you leave the app; if you stay in it, the app asks after half an hour. To check yourself, open **Settings → About → Check for updates**.

**Some updates need a new download.** Changes to the app's built-in Android parts can't arrive that way. The app then shows **A new version is ready to download** once, and **Download version …** stays in **Settings → About**. Tap it, open the file your browser downloaded, and tap **Update**. Your pairings and settings stay. An app installed from Google Play gets these updates from Google Play instead and doesn't show either.

**Stable or Nightly.** The app starts on Stable. Choose **Nightly** under **Settings → About → Update track** to get changes about a week earlier; it can break. The switch needs internet access: offline, the app keeps your choice and switches at a later check. Going back to **Stable** installs an older version until Stable catches up. That one may not show drafts, queued messages or connections the newer version saved, but they are kept on the phone. If you pair again meanwhile, the hidden connections are gone.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **macOS Alpha → Beta**: Open `/Applications/T3 Code (Beta).app` manually and re-pin it to the Dock.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.
