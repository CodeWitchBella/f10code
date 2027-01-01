# Updating T3 Code

T3 Code clients and servers can run on different machines and must share a compatible orchestration protocol. When a server or provider is behind, the sidebar update button and **Settings → Environments** handle updates.

## Update everything at once

Servers running as a T3 Code background service on a machine that is always on (up about 22 hours a day for two of the last three days) download new versions on their current track in advance, but run nothing from them until you ask for the update. Nightly builds can download several times a day. The desktop app and servers installed with apt download nothing in advance. Choose when to update, since restarting can interrupt work.

Click the **Update** button at the bottom of the sidebar (web or desktop) to update outdated providers, behind servers, and the desktop app in one step.

- Hover to preview what will update; click while running to view per-machine progress or retry failures.
- Confirmation dialogs show which machines are skipped (offline or manual-only) and how many active threads will pause/resume.
- Choose **Later** on the desktop restart countdown to restart when ready.

## Switch between Stable and Nightly

Switch each computer where F10 Code runs: for the Flatpak, [install its other branch](./flatpak.md#install); with apt, [change its repository](./install.md#ubuntu); with `install.sh`, use `f10 update --channel` as below.

- Nightly and Stable are the same builds: Stable gets each one about a week later. So leaving Nightly, a background service usually has nothing older to install. Run `f10 update --channel stable` on that host: it follows Stable from then on and stays on its version until Stable passes it. Add `--allow-downgrade` to go back at once.
- A switch is blocked if the machine's database has schema changes the target track doesn't support yet.

## Continue threads after restarts

**Settings → Maintenance → Continue threads after restarts** is enabled by default. After an update, crash, or reboot (once T3 Code starts again), supported active threads automatically resume—and threads waiting on subagents or monitors are woken and notified that background work stopped.

- Threads waiting for your approval/answer/secret—or archived, snoozed, or settled—are not auto-resumed.
- After 3 consecutive crash recoveries of an unfinished turn, the thread waits for your next message.
- Updating from V1? Read [Threads from older T3 Code versions](./thread-migration.md).

## Update a connected server manually

| Situation                           | Action                                                                                                |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Background service / desktop server | Click **Update server** in **Settings → Environments**.                                               |
| Installed `t3` CLI                  | Run `t3 update <version>` on the host (then `t3 service restart` if you declined the restart prompt). |
| Ubuntu (apt)                        | Update with apt, then run `f10 service restart` ([Ubuntu](./install.md#ubuntu)).                      |

For provider CLIs, each server checks npm/Homebrew/pnpm using its own local registry and proxy settings.

## Update providers

Open **Settings → Providers** and click **Update** on a provider or **Update all** across connected environments. A thread gets a new Claude when its VM next starts. Codex and OpenCode in VMs come with F10 Code's own updates instead. Model catalogs refresh automatically. (Provider update checks in **Settings → Maintenance** must be enabled to fetch model catalog updates.)

Turn on **Automatically update provider CLIs** (**Automatic updates** on mobile) in **Settings → Providers → Advanced** to install compatible updates per environment when no agent is working or waiting for your approval. A new release is installed once it has been out for a day, and a failed update is retried once a day later (requires provider update checks).

## Mobile updates

- Update connected environments and providers from **Settings → Environments** on mobile. A provider's own page in **Settings → Providers** can also install a recommended version and copy the update command, and **Update all** at the top of **Providers** updates every provider that is behind on the environments you have selected. It leaves out environments you can only view and installations T3 Code can't update itself, and it is hidden while a project is selected.

The Android app downloads its own updates when it starts and when you come back to it after a while. An update installs the next time you leave the app; if you stay in it, the app asks after half an hour. To check yourself, open **Settings → About → Check for updates**.

**Some updates need a new download.** Changes to the app's built-in Android parts can't arrive that way. The app then shows **A new version is ready to download** once, and **Download version …** stays in **Settings → About**. Tap it, open the file your browser downloaded, and tap **Update**. Your pairings and settings stay. An app installed from Google Play gets these updates from Google Play instead and doesn't show either.

**Stable or Nightly.** The app starts on Stable. Choose **Nightly** under **Settings → About → Update track** to get changes about a week earlier; it can break. The switch needs internet access: offline, the app keeps your choice and switches at a later check. Going back to **Stable** installs an older version until Stable catches up. That one may not show drafts, queued messages or connections the newer version saved, but they are kept on the phone. If you pair again meanwhile, the hidden connections are gone.

## Troubleshooting

- **Version mismatch**: Update whichever side (app or server) the connection notice names.
- **Failed update**: Retry once; confirm you updated the host machine (not just the client) and that only one server owns the T3 home directory.
- **Update refused: run the command from the refusal on the server machine**: A background service last started by an older version may roll an update back when its database upgrade takes long. After an earlier timeout, or with a large database, the server refuses the update from the app and keeps running. Update on the host once instead, in a terminal outside T3 Code, since stopping the service closes T3 Code's terminals. It has no time limit but makes no backup, and the server is down until the upgrade ends:
  1. Stop the service: `systemctl --user stop f10code`.
  2. Copy the database file that the message names, with any `-wal` and `-shm` files beside it. For the default T3 home: `mkdir -m 700 ~/t3-backup && cp ~/.f10/userdata/statev2.sqlite* ~/t3-backup/`.
  3. Run the command from the message (`t3 update --yes --base-dir <T3 home>`). It returns right away and the service finishes the upgrade; follow "Upgrading database (N of M)" in `userdata/logs/boot-service.log` in that T3 home. If the upgrade is interrupted, finished steps are kept and only the interrupted one starts over. Later updates can run from the app again, however long the database upgrade takes.
- **Desktop won't start?** If the recovery window reports an incompatible migration history, use the build that last wrote to the database or install a compatible update. Select **Update** if available or **Copy details** for a bug report.

### Update refused: old service launcher

An app update replaces the server process, but an older background service launcher keeps running until the service restarts. Launchers from before `0.1.17-nightly.20261217.6373` (or launchers whose version cannot be verified) can damage the database if an update rolls back, so T3 Code refuses the remote update and leaves everything running unchanged.

#### If the error gives a `t3 service restart` command

Your service definition already points to a safe launcher, and only the old launcher process is still running. Run the `t3 service restart` command from the error on the server machine (keeping its `--base-dir` flag if shown), wait for the server to reconnect, and update from the app again. You do not need the manual steps below.

#### Manual update on the server

Use these steps when a restart is not enough or the running launcher could not be verified.

> **Warning:** This manual update path makes **no automatic database backup**. Do not skip the backup step below.

First, identify the T3 home directory (`<T3 home>`) and database path for the service:

- The default T3 home is `~/.f10`.
- If the service uses a custom home, run `t3 service status` or check `T3CODE_HOME` in `systemctl --user cat f10code.service` (`~/.config/systemd/user/f10code.service`).
- The database is `<T3 home>/userdata/statev2.sqlite`.

Then follow these steps in order:

1. **Stop the running service** while keeping its service definition installed:
   - If you started `__service-launcher` in the foreground, press `Ctrl-C` in its terminal.
   - Otherwise, run `systemctl --user stop f10code.service`. Keep the unit installed.
2. **Wait for both the launcher and server processes to exit completely** before touching the database: `systemctl --user status f10code.service` shows the service is inactive with no running processes.
3. **Copy the database with its `-wal` and `-shm` files** (this path makes no automatic backup). Replace `~/.f10` with your `<T3 home>`:
   ```sh
   mkdir -m 700 ~/t3-backup && cp ~/.f10/userdata/statev2.sqlite* ~/t3-backup/
   ```
   Use a new backup directory name if `t3-backup` already exists so you never overwrite an earlier backup or mix `-wal` files from different runs. Verify that the main database file and any `-wal` and `-shm` files beside it were copied.
4. **Run the update in a fresh terminal outside T3 Code**:
   ```sh
   t3 update --yes --base-dir ~/.f10
   ```
   Replace `~/.f10` with your `<T3 home>` so an outside shell's `T3CODE_HOME` cannot redirect the update. Pass `--channel nightly` if this host tracks Nightly, or pass an exact release (`t3 update <version> --yes --base-dir <T3 home>`).
5. **Check and repair the service**: With the updated `t3` CLI and the same `--base-dir`, check `t3 service status --base-dir <T3 home>`. If the service is stopped, disabled, or missing, run `t3 service install --base-dir <T3 home>`.
