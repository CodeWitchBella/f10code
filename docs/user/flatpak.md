# F10 Code as a Flatpak

F10 Code's Linux desktop app is a Flatpak, from F10 Code's own repository at dl.f10code.app, not Flathub, with Stable and Nightly as the repository's `stable` and `nightly` branches. It's a sandbox: F10 Code itself runs inside it, and agents run only in [VM threads](./vm-threads.md). It runs on x86-64 and ARM64, with a Wayland session only; there is no desktop app for X11.

## Install

F10 Code's Flatpak runs on the Freedesktop runtime from Flathub, so add Flathub first if you don't have it, then F10 Code's repository:

```bash
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak remote-add --user --if-not-exists f10code https://dl.f10code.app/flatpak/f10code.flatpakrepo
flatpak install --user f10code app.f10code.F10Code//stable
```

This installs for your user. To install for everyone on the computer, leave out `--user` in all three commands, which asks for an administrator password; the app works the same either way.

For Nightly, install `app.f10code.F10Code//nightly`. With both installed, `flatpak make-current --user app.f10code.F10Code nightly` picks the one your app launcher opens. Both share one data folder and one VM helper, so run only one at a time. F10 Code offers its updates in the sidebar like on other platforms, for the branch you installed: to follow the other track, install its branch. Installing the [VM helper](#vm-threads) also allows F10 Code to update itself, unless you already chose; to stop that, run `flatpak permission-set flatpak updates app.f10code.F10Code no`. Without the helper, the first in-app update asks you. On some desktops, such as Niri with GNOME's portal installed, Flatpak can't show that question, and F10 Code shows you the command that allows it instead. An update that needs new permissions can't install from the app: F10 Code shows the `flatpak update` command to run, and offers to restart once that's done. The command lists the new permissions and asks. `flatpak update` also works at any time, and applies the next time you start F10 Code.

Then set up [VM threads](#vm-threads) and [Claude](#claude), [Codex](#codex) or [OpenCode](./providers-opencode.md): no thread runs until the VM threads and one agent are ready.

## What the sandbox does

F10 Code's server, its window and its preview browser all run in the sandbox. They can't see your files, except folders you [grant](#projects) and the list of [SSH servers you trust](#ssh), can't start programs on your computer, and keep the app's secrets through your desktop's Secret portal instead of reading your whole keyring. On an X11 session the app doesn't open and says why: there it could type into any other window.

- **Agents run only in VM threads, and only Claude, Codex and OpenCode.** Each works on a new or an existing branch of the project's Git remote, never in your project folder. Folders without Git can't start threads, and threads without a project aren't offered. A **No project** made by an earlier version keeps its threads but can't start new ones. Remove it like any other project once you don't need them.
- **Terminals open only in VM threads.**
- **Your data is the app's own**, in `~/.var/app/app.f10code.F10Code`, never `~/.f10`: threads, settings, secrets, cloned projects, VMs, and the Claude, Codex and OpenCode logins.

The app's window and its server run apart from each other too. The server can change only its own folders there, not the window's settings, saved connections or logs, which are in `config/f10code`. So that something that took over the server can't use the window to reach further:

- a preview tab opens only web pages, not files on your computer;
- a file picker in the preview browser takes files from an agent, up to 4 GB at a time, but not whole folders;
- an agent's preview downloads arrive only in the server's own folder;
- a page from [a VM's server](./vm-threads.md#open-a-vms-servers) is drawn in a further sandbox, without a network or your files.

### What it doesn't protect

The sandbox contains F10 Code if something takes it over, for example through remote access, the preview browser, or a VM. Such a takeover still has what the sandbox holds:

- this install's threads, settings and secrets, its Claude, Codex and OpenCode logins, and its SSH key (and the keys in your SSH agent, while you [grant it](#ssh));
- the folders you granted, and starting more VMs, which stay jailed as any VM thread is;
- the network, including services that listen only on `localhost` on your computer.

**Files that run when you open a granted folder elsewhere.** A takeover can plant Git hooks, `core.fsmonitor` in `.git/config` (which runs on any `git status`, including your editor's), `.envrc`, editor tasks that run on open, or `package.json` scripts in a folder you granted. They run as you once you work in that folder outside F10 Code. Your editor's workspace trust catches some of these. Projects you only clone into F10 Code are not affected.

What a VM thread keeps from its agent is in [VM threads](./vm-threads.md#what-a-vm-thread-isolates).

## VM threads

The sandbox can't start VMs itself, so a small VM helper on your computer starts them for it. **Settings → VM threads → Availability** shows the command that installs it; run it once in a terminal on your computer (Nightly's says `//nightly`):

```bash
"$(flatpak info --show-location app.f10code.F10Code//stable)/files/libexec/f10-vm/f10-vm-launch" broker install
```

The command also allows [in-app updates](#install), unless you already allowed or denied them. The helper runs the VM launcher, Firecracker and bubblewrap from the Flatpak's own files, which the sandbox can't change, and updates with the Flatpak. Click **Check again** after installing; no restart is needed.

- VMs run only at the isolated level. The other [requirements](./vm-threads.md#requirements) apply as usual; if your computer can't isolate VMs, **Availability** shows the fix, such as adding subordinate user IDs or, on Ubuntu, the [VM launcher package](./vm-threads.md#isolated-vms-on-ubuntu).
- Quitting F10 Code saves its running VMs, and they resume when it starts again, except for [what ends with it](./vm-threads.md#while-a-vm-thread-runs): terminals with the programs started in them, and running turns. An update applies at that next start; if it brings a new VM image, VMs start fresh on it. If F10 Code crashes, or you log out or shut down while it runs, its VMs stop without saving and start fresh next time; their disks stay.
- If **Availability** says the VM helper is from another F10 Code version (after an update, or with Stable and Nightly both installed), restart F10 Code, or run the install command again for the branch you use.

### Remove VM setup

Before you `flatpak uninstall` F10 Code, open **Settings → VM threads** and choose **Remove VM setup**. It stops every VM, deletes every VM thread's disk with its unpushed work and the VM image, and removes the VM helper. Threads stay; running the install command again brings VMs back. Whether F10 Code may [update itself](#install) stays as it is.

If you uninstalled first, run `~/.local/share/f10code-vm/uninstall` on your computer: it stops the VMs, removes the helper and the VM files, and then itself.

## Projects

- **Clone by URL**: pasting a Git URL clones the project into the app's data folder. From a browser or phone, this is how you add projects.
- **Folders on your computer**: choose **Host folder** when adding a project and enter the folder's path. F10 Code shows a command like this, to run on the computer F10 Code runs on:

  ```bash
  flatpak override --user --filesystem=/home/you/code/project app.f10code.F10Code
  ```

  Restart F10 Code and add the folder again. The folder must exist and be a real folder, not a link. F10 Code doesn't offer the command for your home folder or anything that contains it, anything in a hidden folder of your home (such as `~/.config` or `~/.local`), or system folders: a sandbox that can write those can run programs on your computer the next time you log in. Removing the project shows the matching `--nofilesystem=` command to take the access back.

## SSH

F10 Code sees only one file of `~/.ssh`, and can't change it: `known_hosts`, the list of servers your computer trusts. It clones and pushes with an SSH key of its own: **Settings → Source control & issues → SSH** shows its public key to add to GitHub, GitLab or Bitbucket, as an account key or as a deploy key for one repository. Revoke it there if you need to. [SSH device hosts](./devices.md#from-the-flatpak) take the same key. A host is trusted the first time F10 Code connects to it, and refused if its key changes later.

F10 Code reads `known_hosts` when you [add an environment over SSH](./remote-access.md#pair-over-ssh) and it is about to copy settings to that server, to tell you whether your computer already trusts the server's key or knows a different one. Agents and the server in the sandbox can't read it. If `known_hosts` is replaced or first created while F10 Code runs, as `ssh-keygen -R` does, F10 Code keeps seeing the old state until you restart it. To take the access away, run `flatpak override --user --nofilesystem=~/.ssh/known_hosts app.f10code.F10Code`; the dialog then shows only the key's fingerprint.

To use your own SSH agent instead, run the command shown there, then restart F10 Code:

```bash
flatpak override --user --socket=ssh-auth app.f10code.F10Code
```

F10 Code can then sign with every key loaded in your agent while it runs, but never read them. `--nosocket=ssh-auth` undoes it. An agent set up only through `IdentityAgent` in `~/.ssh/config`, as 1Password often is, isn't passed on: set `SSH_AUTH_SOCK` to its socket in your session instead.

F10 Code doesn't read `~/.ssh/config`. It has two SSH configs of its own, kept apart because agents can change the second one, and an SSH config can start programs:

- `~/.var/app/app.f10code.F10Code/config/f10code/ssh/config` is for adding environments over SSH. Put host aliases, `ProxyJump` and the like there. Servers trusted while adding an environment are listed beside it, in the app's own `known_hosts`.
- `~/.var/app/app.f10code.F10Code/data/f10/ssh/config` is for Git (cloning, fetching and pushing) and for [SSH device hosts](./devices.md#from-the-flatpak).

Until December 2026 both used the second one. If you edited it for adding environments, copy your lines to the first one yourself, after checking that they are all yours: F10 Code doesn't copy them, because an agent could have written there. It also trusts servers anew the next time you add an environment.

## Claude

Install Claude and sign in from **Settings → Providers → Claude** or the Welcome page. The login and Claude's settings stay in `~/.var/app/app.f10code.F10Code/config/claude`, not `~/.claude`. To sign in from a terminal instead, run:

```bash
flatpak run --command="$HOME/.var/app/app.f10code.F10Code/data/claude/.local/bin/claude" app.f10code.F10Code auth login
```

`flatpak run --command=claude` doesn't find the app's Claude.

- [Your Claude config in VMs](./vm-threads.md#your-claude-config) comes from that folder, not `~/.claude`: copy a `CLAUDE.md` or skills there to use them.
- [MCP servers you allow in VM threads](./vm-threads.md#mcp-servers) run inside the sandbox, so one starts only if its command is there. Most don't: `npx`, `uvx`, `docker` and the like aren't in the sandbox.

## Codex

Install Codex and sign in from **Settings → Providers → Codex** or the Welcome page. The login and Codex's settings stay in `~/.var/app/app.f10code.F10Code/data/f10/codex/.codex`, not `~/.codex`, so a Codex you already use on this computer keeps its own login. What Codex can do in a VM thread is in [Codex in VM threads](./providers-codex.md#codex-in-vm-threads).

## Not in the Flatpak

- Threads and terminals that run directly on your computer, and agents other than Claude, Codex and OpenCode.
- Pairing over a LAN or Tailscale address. To reach the app from another device, turn on [encrypted remote access](./remote-access-encrypted.md#turn-it-on).
- A [managed policy](./managed-policy.md) set on your computer: the sandbox can't read it.
- GitHub sign-in through `gh`; save a token in **Settings → Source control & issues** instead.
- Importing projects and threads from your agents' history, on the Welcome page or in **Settings → Projects**. The sandbox's Claude starts with no history, and it can't open the folders yours names.
- Importing cookies from other browsers, the `f10` command, the [SnapShots](./snap-shot.md) helpers for GNOME, KDE, Hyprland and Niri, and devices on this computer in the Device panel.
- **Open in**: opening files and folders of this computer in an editor or the file manager. The sandbox keeps F10 Code's server away from your desktop session, so F10 Code doesn't show these buttons; open the folder yourself. Before Linux 7.1, as on Ubuntu 26.04, the sandbox can't do that, so the buttons may show. Connected to another computer whose server isn't in the Flatpak, you still get that computer's editors.
- Opening VM threads in Zed, for now.

## Updating from an older Flatpak

Older versions of the Flatpak ran F10 Code's server outside the sandbox, with your files and `~/.f10`. The sandboxed version starts fresh, and says so once on its first start:

- Threads, projects, settings, saved connections and provider logins don't carry over. Sign in to [Claude](#claude) or [Codex](#codex) again; your `~/.claude` and `~/.codex` config doesn't carry over either.
- Your old data stays in `~/.f10`. A server installed on the same computer (`f10code-server`, or `install.sh`) uses it; add it to the Flatpak as a remote environment to reach those threads.
- The older Flatpak set up an `f10` command at `~/.f10/bin/f10` that runs F10 Code's server from the Flatpak's files outside the sandbox, on `~/.f10`. It still does that when you run it. If you don't want it, and `grep app.f10code.F10Code ~/.f10/bin/f10` finds the Flatpak in it, remove it and the `f10` link to it in `~/.local/bin` or `~/bin`: `rm ~/.f10/bin/f10 ~/.local/bin/f10` (or `~/bin/f10`). A server installed with `install.sh` sets up its own again.
