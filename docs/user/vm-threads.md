# VM threads

A VM thread runs its agent in a virtual machine of its own, on the machine that runs the T3 Code server. The agent works on a clone of your project's Git remote and can't read your files, use your logins, or reach your network. In F10 Code, every thread is a VM thread.

VM threads use [Firecracker](https://firecracker-microvm.github.io/), need a Linux server with KVM, and run [Claude](./providers-claude.md), [Codex](./providers-codex.md#codex-in-vm-threads) or [OpenCode](./providers-opencode.md). A server that can't run VMs says **This server can't run agents**, with the reason and the fix; its threads, files and Git stay usable.

## What a VM thread isolates

- **Files**: The VM has its own disk holding a clone of the thread's branch at `/workspace`. Your home folder, your agents' and T3 Code's settings, other projects, and anything in your project folder that you haven't pushed are not in it.
- **Logins and secrets**: No environment variable or credential from your machine enters the VM. T3 Code adds your Claude or Codex login to the agent's requests to Anthropic or OpenAI on the host, adds the project's [network credentials](#network-credentials), and those you [gave this VM](#when-an-agent-asks-for-a-credential), to requests for their hosts, and pushes upstream with your Git credentials on the host. OpenCode's sign-ins are in [a VM of their own](./providers-opencode.md#where-your-sign-in-is-kept), which no thread's VM can read.
- **Network**: The VM has no network card and no DNS. Every request goes through T3 Code, which blocks everything except the agent's own service (Claude, or OpenAI's models for Codex; OpenCode asks its models from its own VM), the project's repository, T3 Code's tools for the thread, [MCP servers you allow](#mcp-servers), and HTTPS to hosts on the project's [network allowlist](#network-allowlist). Your computer, your local network, and the T3 Code server are not reachable from the VM. Codex's web search and Claude's run at OpenAI and Anthropic, so the allowlist doesn't limit what they find or are asked.
- **Agent configuration**: Claude gets no MCP server configuration, settings (`settings.json` holds hooks, permissions and environment values), login, or history from your machine, and none of the provider instance's launch arguments. Unless you turn off [**Your Claude config in VMs**](#your-claude-config), it gets a read-only copy of your `CLAUDE.md`, skills and plugins. The project's own `.claude` folder and `CLAUDE.md` come with the clone and apply. Codex gets [nothing of your configuration](./providers-codex.md#codex-in-vm-threads), and neither does OpenCode.
- **T3 Code tools**: The agent can message you (`send_to_user`), hand back results (`t3_submit_output`), wait for its own background work (`t3_background_wait`), [ask you for a credential](#when-an-agent-asks-for-a-credential) it never sees (`request_secret`), [ask you for a higher task limit](./subagents.md#when-an-agent-asks-for-a-higher-limit) (`request_task_limit`), and check and show [visuals](./html-renders.md) (`html_preview`, `html_render`), which T3 Code draws on your machine in Chromium's sandbox. It can also [delegate tasks](./subagents.md#delegation-in-a-vm) that run in the same VM or a new one, and check, cancel and message those and answer their questions (`delegate_task`, `task_status`, `task_cancel`, `t3_thread_send`, `t3_pending_request`). For a project on github.com it can read [pull requests and CI logs, wait for checks, and open pull requests](#pull-requests-and-ci) (`pull_request_list`, `pull_request_read`, `ci_logs`, `watch_pull_request`, `unwatch_pull_request`, `pull_request_create`). It can read the threads in its VM and [those you let it read](#reading-other-threads) (`t3_thread_list`, `t3_thread_search`, `t3_thread_read`). It can't start, read, or control any other threads, projects, previews, devices, worktrees, or settings, and your own [MCP servers](./tools.md) are available only if you [allow them](#mcp-servers).

## What a VM thread doesn't isolate

- **A flaw in Firecracker or KVM**: code that gets out of the VM lands in the Firecracker process on the host. How much it reaches there depends on the VM's isolation level, the stronger your host allows, shown under **Availability** in the VM isolation settings and in the VM badge's tooltip:
  - **Isolated**: Firecracker runs as a user ID of that VM's own, one of your subordinate user IDs (`/etc/subuid`), not as you, in a folder holding only that VM's own files, with no network at all, and with Firecracker's seccomp filters. Your home folder, your session's services and other VMs are out of reach. Like any user on the host, it can still read files everyone may read.
  - **Contained**, where the host can't isolate VMs: Firecracker runs as your user with no network. It can read your files but write only that VM's own folder. Code that also gets past its seccomp filters has the rest of your user's access.

  Either way, the VM still runs on your computer. For code you expect to attack the VM itself, such as malware, use a separate machine.

- **Allowed destinations**: Anything in the VM can send what it reads, including [your Claude config](#your-claude-config) while it's handed to the VM, to the hosts on the allowlist (to a [download-only](#download-only-hosts) one, only what fits in the addresses it asks for), can make requests of the thread's agent on your account, which count against your plan or API credits, and can use its network credentials for anything their hosts allow. A page the agent previews reaches the same hosts, except download-only ones, from your machine, without those credentials.
- **Chromium's sandbox**: A page the agent makes, or a [server in the VM](#open-a-vms-servers) you open, is drawn by a browser outside the VM, on your machine. Code that gets out of the browser's sandbox runs as your user. In the [Flatpak](./flatpak.md), the browser of a VM's servers has a second sandbox around it, without your files or a network. A page that uses more than 2 GB of memory is stopped. The exception is a page the agent makes, in the Flatpak or without systemd: it can use up your machine's memory.
- **MCP servers you allow**: The agent can call any tool of an [MCP server you allow in VM threads](#mcp-servers), with the credentials you gave it, and send what the tools return wherever the VM can reach.
- **Your repository**: The VM can fetch every branch on the project's Git remote, and push to any of them as you, the default branch included, as far as the remote's own rules let you. Protect the branches it must not change on the remote, with rules that you can't bypass either, and treat what it pushed like work from an untrusted contributor, including any CI it triggers and any script in it you run. Your local branches, stashes and tags stay out of its reach. See [Git and pushes](#git-and-pushes).
- **Resources**: Each VM can use the CPUs, memory, and disk set in [settings](#settings), and a single push from a VM is limited to 1 GiB.

## Requirements

- A T3 Code server on Linux, on x86-64 or ARM64. The VM runs where the server runs; any client can use it, locally or remotely.
- In the [Flatpak](./flatpak.md), F10 Code's [VM helper](./flatpak.md#vm-threads) on the host, which **Availability** shows how to install. The Flatpak runs VMs isolated only.
- KVM: the server's user must be able to read and write `/dev/kvm`. On Ubuntu, F10 Code's [VM launcher package](#isolated-vms-on-ubuntu) opens it, without a restart. On other distributions that keep it to the `kvm` group, add the user the server runs as (`sudo usermod -aG kvm "$USER"`), then restart the computer: the group counts only from a new login, and a server that runs in the background keeps the old one. VM threads need no root access otherwise, except to install the VM launcher package on [Ubuntu](#isolated-vms-on-ubuntu).
- For the isolated level: user namespaces, Landlock, and 65,536 subordinate user and group IDs for your user in `/etc/subuid` and `/etc/subgid`. Fedora gives each new user these. If yours has none, **Availability** shows a `sudo usermod --add-subuids … --add-subgids …` command that adds a free range. Without them, VMs run contained where systemd can sandbox a user service and the kernel is Linux 7.1 or later (Landlock ABI 9), and otherwise don't start, with **Availability** saying why. Ubuntu needs F10 Code's VM launcher package first; see [Isolated VMs on Ubuntu](#isolated-vms-on-ubuntu).
- A systemd user manager: each VM runs as a systemd user service of the server's user, started through F10 Code's VM launcher, `f10-vm-launch`. Desktop sessions have one. On a headless server, run `sudo loginctl enable-linger "$(id -un)"` so it starts at boot and outlives your SSH sessions.
- `git` and `mksquashfs` (squashfs-tools) on the server's `PATH`, and `mkfs.ext4` (e2fsprogs) on the `PATH` or in `/usr/sbin` or `/sbin`. For the isolated level, also `setfacl` (the `acl` package).
- A Git project, cloned in full: a partial clone (`git clone --filter`) lacks files VMs need, so clone it again without `--filter`. Folders without Git and threads without a project can't start VM threads. In a [multi-repo project](./multi-repo-projects.md), the VM gets only the project folder's own repository.
- A Claude instance signed in with a Claude subscription or an Anthropic API key. Instances that use a custom `ANTHROPIC_BASE_URL` or router, Bedrock, Vertex, or an `apiKeyHelper` can't run VM threads. Or a Codex instance, signed in as [Codex in VM threads](./providers-codex.md#codex-in-vm-threads) says. Or [OpenCode](./providers-opencode.md), signed in to one of its accounts or with its free models on.

Check **Settings → VM threads → Availability** to see whether the server is ready and, if not, what is missing. It checks again after a settings change, when an app connects, and when you open the model picker or refresh providers.

## The VM image

The first VM thread you start downloads the VM image from dl.f10code.app, about 90 MB; the thread shows **VM · Downloading image** until it's done, and its first turn waits for it, with a progress bar. **Availability** in the VM isolation settings says when the image isn't downloaded yet. The image goes in a folder of its own in `vm/images` in the server's home folder (`~/.f10` unless you changed it; in the Flatpak, `~/.var/app/app.f10code.F10Code/data/f10`), using less than 1 GB of disk space:

- `rootfs.ext4`: the VM's file system (Debian with Node.js, Git, and curl), built by F10 Code's CI from `packages/vm-firecracker/image/Containerfile` for your version.
- `vmlinux` and `firecracker`: the VM kernel and Firecracker.
- `f10-vm-launch` and `bwrap`: F10 Code's VM launcher and the bubblewrap it jails isolated VMs with.

Every file is checksum-verified before it's used. When an update to T3 Code changes the image, the server downloads the new one into a new folder in the background, writing its progress to `build.log` there. A VM that starts during an update waits for it, and VMs already running pick up the new image the next time they start. **Availability** in the VM isolation settings shows an update in progress or a failed one; the next VM start tries again.

Servers of different versions on one home folder each use their own image folder. A folder no server has started a VM from for 14 days, and that no VM's disk still uses, is deleted, but the two most recently used always stay.

A development server run from a checkout (`vp run dev`) never downloads the image; it uses the folder for the checkout's image files, which `vp run vm:image` builds; run it again after changing them. `vp run vm:image` builds the file system with rootless Podman and e2fsprogs ([development runbook](https://github.com/pingdotgg/t3code/blob/main/docs/operations/00_development.md#first-checkout) for `vp`). It rebuilds only what changed (`--force` rebuilds everything, `--base-dir` builds into another T3 home), and also builds T3 Code's guest agent, which needs Rust with the `x86_64-unknown-linux-musl` target (`rustup target add x86_64-unknown-linux-musl`); on ARM64, `aarch64-unknown-linux-musl`, and it builds the kernel, Firecracker and the launcher with [Nix](https://nixos.org/download).

No agent is part of the image. Codex runs in the version your T3 Code was built with, downloaded once from OpenAI's releases on GitHub and checked against the checksum T3 Code carries (about 200 MB). It changes with T3 Code, not with the Codex on your machine. OpenCode comes the same way (about 130 MB), the first time you add it or sign in.

For Claude, a VM thread runs the Claude version its Claude instance has on your machine, so updating Claude for the instance updates it in VM threads too. If that version wasn't tested with your version of T3 Code, is older than 2.1.89 (the first version Anthropic signs), or can't be downloaded, the VM runs the version T3 Code was built with instead. T3 Code downloads each version from Anthropic once, checks that Anthropic signed it, keeps it in `vm/claude` (about 180 MB per version), and removes versions no Claude instance uses any more. A VM that's running keeps its version until it next starts. If a version's download isn't signed by Anthropic, or doesn't match what Anthropic signed, VMs that would run it don't start, and say why.

The image comes with Node.js, Python 3.15, [uv](https://docs.astral.sh/uv/) and Git. Every VM runs T3 Code's image; you can't swap in your own, but a project can add tools and package caches to it with a [setup](#project-setup). In a running VM only `/workspace`, `/home/agent`, `/tmp`, and `/run` are writable. On a checkout, Podman keeps the `node` base image the Containerfile names to speed up `vp run vm:image`; remove it with `podman rmi` to reclaim about 250 MB.

## Project setup

A project's setup installs the tools its VM threads need, such as compilers, language runtimes and system packages, and fills package caches, so threads don't download the same packages again. It runs once over T3 Code's image, as root inside a VM of its own, never on your machine, and the project's VM threads start with its result.

It doesn't change a thread's checkout. To install a project's dependencies there, or to build it, use an [action that runs on creation](#actions-that-run-by-themselves): with a filled cache, `pnpm install` in it downloads no packages that are in the cache.

A setup has files to copy and commands to run, and can come from two places. If both are there, the repository's runs first:

1. The `vmSetup` section of `.f10code.yaml` at the root of the repository, for everyone who works on it.
2. **Settings → Projects → (project) → VM threads → Setup**, kept in the server's settings, for your server only. Changing it needs provider management permission.

### Start from a suggestion

If the project's folder has a `pnpm-lock.yaml`, `Cargo.lock` or `uv.lock`, **Setup** suggests files and commands for it. **Add here** puts them in the fields, where you can change them. **Write to .f10code.yaml…** shows the change to the file in your project folder and then writes it. If the commands need hosts that aren't on the project's [network allowlist](#network-allowlist), Settings lists them, and **Allow these hosts** adds them. It knows them from the lockfile: a registry that only `.npmrc` or another configuration file names isn't listed, so add it yourself.

The suggestions name versions where the project does, such as pnpm's. Update them when the project moves to another one.

Suggestions and writing the file are there while the settings show a single project whose folder is the root of its repository, and not a link to it.

### `.f10code.yaml`

```yaml
# yaml-language-server: $schema=https://f10code.app/schema/f10code.json
vmSetup:
  copy:
    - pnpm-lock.yaml
    - pnpm-workspace.yaml
    - "**/*.patch"
  run: |
    npm install -g pnpm@10.20.0
    pnpm config set --global store-dir /home/agent/.local/share/pnpm/store
    pnpm fetch --ignore-scripts
```

A thread uses the file from the commit it starts from: the tip of a new branch's base, or of the existing branch. So commit and push it, and start a new thread. The copy in your project folder doesn't count until then. To have an agent commit it, start a VM thread with your uncommitted changes included. A thread can't start from a commit whose `.f10code.yaml` has an error, and says what is wrong.

Move your own setup into the file by writing it there from **Setup**: it replaces the `vmSetup` section, while a suggestion is added to it. Once new threads start from a commit with it, clear the fields, or the commands run twice.

### What the commands get

- **Files.** The commands start in `/workspace`, which has only the files you name, from the thread's starting commit: no other files, and no Git history. Name a file by its path from the repository's root, or several with a pattern: `**/Cargo.toml` in any folder, `packages/**` for all of a folder. In the YAML file, put quotes around a pattern that starts with `*`. Without commands the files do nothing, and a file the commit doesn't have is left out.
- **A lockfile in a subfolder** gets no suggestion. Copy `native/Cargo.lock`, for example, and start its commands with `cd native`.
- **Network.** They reach it like a VM thread, through the project's [network allowlist](#network-allowlist) and [credentials](#network-credentials), but not Claude, the project's repository, or T3 Code's tools. `apt-get` installs over HTTPS from `snapshot.debian.org` as of the image's build (`deb.debian.org` for an image built with `vp run vm:image`), so put that host on the allowlist.
- **What stays.** Changes anywhere in the VM's file system (`/usr`, `/opt`, `/etc`, …) stay, read-only, in the project's VM threads. Each thread's home folder starts with the files in `/home/agent`, which is `HOME` for the commands too, and can change them for itself. Changes in `/workspace` and `/tmp` are dropped, and programs left running are stopped at the end. The agent runs as the user `agent`, so install tools where every user finds them, such as `/usr/local/bin`.

A command that fails stops the setup. For a new VM, a setup that fails, or still runs after 30 minutes, fails the start, which shows the end of its output. Fix it, push the fix if it's in `.f10code.yaml`, and send again. While a setup runs, the thread's status says so, and stopping or deleting the VM waits until it ends. A fetch command fails on a branch without its lockfile; `if [ -f pnpm-lock.yaml ]; then pnpm fetch --ignore-scripts; fi` skips it there.

### When it runs again

Threads share one result while the setup is the same, whichever branch they start from. The next new VM thread makes it again after a change to the commands, to the content of a copied file, to the network allowlist or credentials (a renewed token included), and once a week. So copy only what the commands read: with a lockfile, each update of a dependency makes the setup run again. Changes to other files don't count.

Existing VM threads keep the setup they were made with until **Delete VM**, except after an update that changes T3 Code's image: their VMs then start with the setup run again over the new image. If that fails, the VM starts without it, so you can still get to your work. The thread says so, and the next start tries again. The home folder keeps the caches it was made with.

A project with no setup in either place runs none.

### What a shared cache saves

Threads share the cache on your disk, so it takes its space once, and packages in it aren't downloaded again. A thread that changes its lockfile downloads the difference. Installing still puts the packages into each checkout: a large `pnpm install` copies as many files as before, takes about as long as it would with the packages downloaded already, and `node_modules` takes its full size in every thread. Some things aren't in the cache: what a package's own install script downloads, such as Puppeteer's browser, and the build tools uv may need for a package.

### Who decides what runs

Whoever can push a branch decides the setup of new VMs that start from it, and an agent in a VM can push. It runs in a VM either way, but review changes to `.f10code.yaml` like any other code you run.

A branch can also make the result that threads on other branches use, but only when the commands, the copied files and the network access are the same. What the commands download isn't compared. Use locked installs, and exact versions where you can.

## Actions that run by themselves

A [project action](./t3-json.md#project-actions-scripts) can prepare each thread's checkout, or clean up after it. Turn that on in the action's editor, or in `t3.json`:

- **Run when a new thread's VM is ready** runs it in `/workspace` when the VM has the thread's branch, for example to install dependencies or build. The agent starts right away, or after the action with **Wait for it to finish before the agent starts**.
- **Run in the thread's VM when the thread settles** runs it each time, for example to stop a service or upload a report.

Use [**Setup**](#project-setup) for tools and package caches: it runs once for the project, as root, and never sees the checkout. An action runs in every new VM, as the user `agent`, in the checkout. A `t3.json` written for T3 Code may already have such actions: they run in the VM here, so a tool they call has to be installed there.

- The action on creation runs once per VM. Stopping, hibernating or restarting doesn't bring it back; after **Delete VM**, the next message runs it again in the new VM. Threads that work in the same checkout don't run it again, and one with a worktree of its own there runs neither kind.
- The conversation shows its progress and last lines, with **Open terminal** for the rest and **Cancel** while the agent waits for it.
- If the agent waits and the action fails or is cancelled, the turn fails and says why, with the exit code if there is one. Fix it, then send another message to run it again in the same VM. If the agent doesn't wait, it carries on, and the thread shows that the action failed.
- If the VM or F10 Code stops in the middle, the action starts over, so write it to work on files a first try left behind. If the agent didn't wait, that happens with your next message, on top of what the agent has changed since.
- It has the project's [network allowlist](#network-allowlist) and [credentials](#network-credentials), and only files that are in the repository: a `.env` from your computer isn't there. `T3CODE_PROJECT_ROOT` and `T3CODE_WORKTREE_PATH` are both the thread's folder in the VM.
- A settling thread starts its stopped or hibernated VM for the action. Both together get 5 minutes, then the action is ended. Threads that share a VM's checkout run it once, when none of them is open any more. An archived thread doesn't run it, and without a VM it is skipped.

## Isolated VMs on Ubuntu

VMs need a small package on Ubuntu, `f10code-vm-launcher`. It needs Ubuntu 26.04 or newer; 24.04 isn't supported.

The apt package `f10code-server` brings it along. With any other install, such as the Flatpak or a server installed with `install.sh`, add F10 Code's apt repository (`nightly.sources` for Nightly) and install it yourself:

```sh
sudo curl -fsSLo /etc/apt/sources.list.d/f10code.sources https://dl.f10code.app/apt/stable.sources
sudo apt update && sudo apt install f10code-vm-launcher
```

`sudo apt upgrade` keeps it current. If **Availability** says the launcher doesn't match, run `sudo apt update && sudo apt upgrade`, and update F10 Code itself if it isn't from apt.

To remove it, run `sudo apt purge f10code-vm-launcher`. The repository and the `uidmap` and `acl` packages stay.

### What the Ubuntu package changes

It loosens two of Ubuntu's defaults, to about what Fedora has:

- **User namespaces.** Ubuntu lets a program use them fully only if an AppArmor profile allows it. The package adds a profile for F10 Code's launcher, `/usr/libexec/f10-vm/f10-vm-launch`. This reaches further than VMs: any program run by a user who starts the launcher can get the same access through it.
- **`/dev/kvm`.** Ubuntu opens it only to the `kvm` group. The package opens it to every account on the computer, because each VM runs as a user ID of its own, which has no groups.

It also installs `uidmap` and `acl`, which the launcher needs.

These limits are defense in depth, not a security boundary: they make bugs in Linux harder to reach. We think loosening them is a better tradeoff than running a service as root. To keep them, don't install the package. VM threads then can't run on that computer, and you can't use `f10code-server` there either, since it needs the package.

## Start a VM thread

1. Start a new thread in a Git project.
2. Choose where the agent works:
   - **New branch** starts a branch of the thread's own, from the remote's default branch or another base you pick.
   - **Existing branch** works on a branch that's already on the remote. Several threads can work on the same one.

   The VM has only what's on the remote. If the branch you pick has commits you haven't pushed, or changes you haven't committed, the new thread says so: push them first, or [include them](#include-your-local-changes), if the agent needs them.

3. Send your first message. T3 Code starts the VM and checks out the branch in `/workspace`; your project folder doesn't change. A project's first VM thread takes longer to start, because T3 Code first makes the read-only copy of the repository that the project's VM threads share.

The thread details show the branch, and clicking it copies its name. A new branch appears on the remote once the agent pushes it. A project [without a remote](#projects-without-a-remote) uses your local branches instead.

A thread is a VM thread from creation to deletion; it can't move into or out of a VM. Until its first message you can switch it to any instance that can run VM threads. After that it keeps its agent, Claude, Codex or OpenCode, since its VM is set up for that one, and you can switch only between models and instances of it. The model picker says why the others are off. [Sending to several models at once](./thread-sidebar.md#start-in-the-background-and-multi-model-runs) starts a thread for each, in a VM of its own.

Other ways to start one. A request for a worktree becomes a new branch in a VM, and one for the project checkout an existing branch in a VM:

- **Scheduled tasks**: in **Settings → Scheduled tasks**, set a task's workspace to **New branch** or **Existing branch**.
- **Agents in VM threads**: They can [delegate tasks](./subagents.md#delegation-in-a-vm) within their VM or to a new one, but not start other threads.

### Threads from before

Threads that ran on your machine, including ones imported from T3 Code, are in **Archived threads**. You can read and unarchive them, but not continue them: start a new thread instead. On phones, unarchive a thread to read it. Their worktrees and branches stay where they are, and scheduled tasks that wrote to them are turned off.

## While a VM thread runs

- The thread header shows the VM's state: **VM · Running**, **Starting**, **Stopping**, **Stopped**, **Hibernated** (saved, see below), **Not created** (before the thread's first turn or terminal), or **Deleted** (after **Delete VM**). **Failed to start** and **Stopped unexpectedly** show the reason on hover; the next turn or terminal tries again.
- The VM starts with the first turn or terminal. It hibernates once nothing has used it for the **Idle timeout** (2 minutes by default): no turn, open terminal, running command, connection a process in the VM holds open to the internet or to T3 Code, or [page of the VM](#open-a-vms-servers) you're looking at. Background work the agent waits on keeps the VM running. Claude hibernates with the VM and picks up where it left off on the next turn. A stopped VM keeps its disk and starts again on the next turn.
- Hibernating writes the memory the VM has used to disk (up to its **Memory** setting) and stops it, and the next turn or terminal resumes it in well under a second, with whatever the agent left running, such as a database or a dev server. Its clock catches up with the host's within a second of resuming. A saved VM shows **VM · Hibernated** and stays saved across a T3 Code server restart, for up to 7 days (less when disk space runs short). A VM starts fresh instead after **Stop VM**, **Delete VM**, or archiving the thread, after an update that changes the VM image or a change to its vCPUs or Memory, or when it can't be resumed or there isn't room on disk to save it. What ran in it has then ended; its disk stays, except after **Delete VM**. If something you or the agent had started, such as a dev server, was still running and you didn't end it yourself with one of those, the thread says **The VM started fresh** at that point in the conversation. After a crash it says so even if nothing was running.
- **Stop** interrupts the agent in the VM. **Force stop** stops the whole VM with everything the agent started in it; the disk stays.
- Stopping the T3 Code server, or quitting the desktop app that runs it, saves its running VMs the same way, even ones with an open terminal or a running turn. The VM's memory and disk come back, but open terminals and the programs started in them end, and a running turn is interrupted. Commands an agent left running in the background end too, and it's told so with your next message. Services, programs detached from the terminal, such as with `setsid`, and a command the interrupted turn was running keep running, so an agent that repeats that command can have it running twice. A VM that takes too long to save is stopped and starts fresh, and so are the VMs of a server that ends without stopping them, such as in a crash: the next server start stops them, and their disks stay. A turn the restart interrupted [continues](./updating.md#continue-threads-after-restarts) as in other threads.
- Images you attach reach the agent as usual, and so do PDFs with Claude. Other files are copied into the VM under `/home/agent/.t3/attachments`, and the agent gets that path.
- The thread's title and branch name come from the thread's own model, run in its VM, not from the **Text generation model** setting. Naming a new thread's branch starts its VM a little before its first turn. **Regenerate title** needs the VM's disk, so it fails before the first turn and after **Delete VM**.

## Terminal

A VM thread's [terminals](./terminal.md) open `bash` inside its VM, as the user `agent` in `/workspace`, and start the VM if needed. Project actions run there too. Use it to inspect the agent's work or to test the isolation yourself. An open terminal keeps the VM running, until you settle the thread: that closes terminals in which nothing runs.

Commits you make in the terminal of a thread nobody has written to yet stay in its VM on the branch you made them on. If the first message starts a new branch, find them with `git branch` and merge them.

A terminal's shell uses T3 Code's proxy like the agent's commands do, so allowed hosts answer there too. Outside a turn, a blocked request shows only its error in the terminal: `Blocked by T3 Code's VM network policy: …`.

## Your Claude config

With **Settings → VM threads → Your Claude config in VMs** on (the default), a VM thread's Claude gets your `CLAUDE.md`, your skills, and the plugins you installed for your user and turned on, from the Claude folder of the thread's Claude instance (`~/.claude`, or the instance's own folder). They're read-only in the VM: the agent can't change them, and nothing it changes reaches your machine. Settings, logins, history and the rest of the folder never go in. Plugins can bring hooks and MCP servers of their own; those run inside the VM, under its network policy.

T3 Code copies these files when a VM starts, so a change shows up the next time a VM starts, and a saved VM then starts fresh. A link that leads out of the skill or plugin it's in, a link at `CLAUDE.md`, `skills` or `plugins`, files T3 Code can't read, `.git` folders, and skills or plugins past 256 MB or 20,000 files in total are left out, and the server log says which. A VM's terminals see your `CLAUDE.md` and skills; to load a plugin there too, run `claude --plugin-dir /opt/claude-user/plugins/<plugin>`.

The agent can read these files and, like anything else it reads, send them to the hosts the VM can reach. Turn the setting off if they hold anything you wouldn't hand an untrusted agent; VMs then start without them.

## Access

The **Access** button, beside the model in a VM thread's composer and beside the permissions of a new thread, shows what the thread's VM may reach: the project's [pull requests](#pull-requests-and-ci), [other threads](#reading-other-threads), hosts on the [network](#network-allowlist), [credentials](#network-credentials) and [MCP servers](#mcp-servers). It covers the whole VM, terminals included, not one agent. Permissions are separate: they decide what the agent asks you about.

A thread follows its project's settings until you change something here for this thread:

- **Forge**: what agents may do with the project's pull requests on GitHub: **Off**, **Read**, or **Read + open PRs**, the default.
- **Can read**: hand over a thread, or turn a project on to let agents read every VM thread in it. See [Reading other threads](#reading-other-threads).
- **Network**: turn a host off, choose what it takes ([**All requests** or **Download only**](#download-only-hosts)), or type one to add it. Turning off `files.pythonhosted.org` also turns off a wildcard that covers it, such as `*.pythonhosted.org`.
- **Credentials**: turn off one the project has, or remove one you [gave this VM](#when-an-agent-asks-for-a-credential). New ones for the project are added in Settings.
- **Raised task limits**: what you allowed when [an agent asked for more](./subagents.md#when-an-agent-asks-for-a-higher-limit), with **End** for each. Listed only while one is raised.
- **MCP servers**: turn off an allowed one. A server you haven't allowed in Settings isn't listed. One you turned on for a new thread and then stopped allowing in Settings is listed as not allowed: remove it, or the thread can't start.

Changes apply to a running VM at once, and taking a host away closes the connections open to it. What you chose for the thread is marked, and the button reads **Access · Changed**. Take one choice back with the arrow beside it, or all of them with **Follow the project**, which leaves credentials you gave the VM and raised task limits. Everything you didn't change keeps following the project, including later changes to it.

What you take away also goes away in the VMs that the thread's agents started for their [tasks](./subagents.md#a-subagent-in-its-own-vm), and in the ones those started. That includes what the thread loses because the project's access changes or because you choose **Follow the project**. A wildcard that only the subagent's VM has goes off there entirely when the thread loses a host it covers. What you add stays with the thread you add it to, and turning something on again doesn't turn it on in the others. To give a subagent's VM more, change its own **Access**. A credential you gave a subagent's VM stays there until you remove it.

A new thread keeps your choices with its draft and starts with them. Moving the draft to another project or machine drops them, so **Auto balance** is off while a draft has any. A scheduled task has the same choices under **VM access**, for the threads it starts.

On your phone, a new thread has **Access** above the message field, a VM thread has **VM access** in its model settings, and a scheduled task has it too. A thread you queue while offline starts with the choices you made for it. The project's own access is set from web or desktop.

An agent can't change its access, or any other thread's: it can only tell you what it couldn't reach, or ask you for [a credential](#when-an-agent-asks-for-a-credential) or [a higher task limit](./subagents.md#when-an-agent-asks-for-a-higher-limit). Changing access needs provider management permission; without it, you can see it.

## MCP servers

VM threads get none of your [MCP servers](./tools.md) until you allow one in **Settings → VM threads → MCP servers in VMs**. Only servers that run a command can be allowed; servers you reach at an address can't be used in VM threads.

An allowed server runs on your machine, not in the VM, with the command and secrets you configured, in an empty folder rather than your project. From your own environment it gets only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM` and `USER`; anything else it needs goes in its environment variables in **Settings → Tools**. Each VM thread that uses it gets its own copy of the server, which stops, with anything it started, when the thread's VM stops or is saved. The VM never sees the server's command or secrets, only its tools. If it stops by itself, T3 Code's log has the end of what it printed.

Changing an allowed server's command, arguments or environment variables turns it off for VM threads again, so allow it once more if you still want it there.

Each allowed server is a way out of the VM: the agent can call any of its tools, with your credentials, whatever you ask it to do. Allow only servers whose every tool you'd hand an untrusted agent. A thread's agent picks up a newly allowed server with your next message, even while its background commands, agents or scheduled wakeups are pending; turning one off cuts it off at once. To have a changed `${NAME}` variable read again, turn the server off and on: your next message uses the new value.

## Network allowlist

**Settings → VM threads → Access → Network allowlist** has the hosts every VM thread may reach. A project can have its own list instead, in **Settings → Projects → (project) → VM access**, and a thread can differ from it in its [**Access**](#access) menu:

- Add a host name such as `registry.npmjs.org`, or `*.example.com` for every name below `example.com` (not `example.com` itself). IP addresses and ports can't be added; the list holds up to 200 hosts.
- Allowed hosts are reachable over HTTPS on port 443 only, through a tunnel T3 Code doesn't decrypt unless the host is [download only](#download-only-hosts) or has a [credential](#network-credentials). Plain HTTP stays blocked. An allowed name that resolves to a local, private, or Tailscale address is blocked too.
- Changes apply at once, without restarting VMs. Taking a host off also closes the connections VMs have open to it.
- A [visual](./html-renders.md) that a VM thread's agent shows can reach the same hosts, except download-only ones, from the device you read it on and without your [credentials](#network-credentials).
- What the agent writes follows the list too. T3 Code loads an image, video or link icon in a VM thread by itself only from an allowed host, because its address could carry something the agent read. Any other shows as **This site isn't allowed in this thread** with its address, which you can still open; it loads once you allow the host.
- The list is stored in the server's settings, never in `t3.json`, because the agent can edit and push the repository's files. Changing it needs provider management permission.

Only tools that send their requests through T3 Code's proxy reach the network. The agent and VM terminals get `HTTP_PROXY` and `HTTPS_PROXY` (in upper and lower case) and `NODE_USE_ENV_PROXY`, which Git, `curl`, `wget`, npm, pip and Node's built-in `fetch` follow. These fail inside a VM even for allowed hosts: `git@` (SSH) remotes, databases and other raw TCP, UDP, and tools that ignore the proxy settings or look up host names themselves. A failure that never reaches the proxy shows no blocked notice; the agent only sees a connection or DNS error.

A VM can hold 512 connections through the proxy at once. Past that, new ones get `503` until some close.

### Download-only hosts

Many package registries take uploads on the same host as downloads, so a thread that can install from `registry.npmjs.org` could also publish your project's source there. Choose **Download only** for such a host: threads can fetch from it, and T3 Code refuses uploads.

Pick it when you add the host, or later in the menu on its row: in settings, in a thread's [**Access**](#access), or on your phone. New hosts start at **All requests**, and well-known registries, such as npm's, PyPI or crates.io, at **Download only**.

- **It isn't a full stop to leaks.** The address of a download can still carry data to the host, any number of times. Go's module proxy (`proxy.golang.org`) goes further: it contacts the address in a module's path itself, so data put in that path can reach a stranger's server.
- **T3 Code decrypts the host's traffic** to tell downloads from uploads, the same way it does [for a credential](#network-credentials). Tools that don't use the VM's certificates, such as Java's (Maven, Gradle), fail for these hosts.
- **What stops working with such a host:** `git clone` and `git fetch` over HTTPS, `npm publish` and publishing with other tools, and container pushes. Keep `github.com` at **All requests** if the agent must clone other repositories from it; the project's own repository doesn't need it.
- **Pages can't use these hosts.** T3 Code can't hold a page to downloads, so [visuals](./html-renders.md), MCP apps and [the VM's servers](#open-a-vms-servers) you open load nothing from them, nor from a wildcard that covers one. When a page asked for such a host, a line below it names the host, and **Allow all requests** asks before it changes that one host for this thread, not a wildcard it falls under, and loads the page again.
- **Wildcards:** the most specific entry decides. With `*.example.com` as download only and `cdn.example.com` at **All requests**, `cdn.example.com` takes everything and the other names only downloads. The other way round works too, so removing a download-only host that a wildcard at **All requests** covers allows uploads to it again.

For an npm registry, also turn on **npm registry** in the same menu; for `registry.npmjs.org` it's already on when you add the host. Any host can be marked as one, for private registries. `npm audit` then works although it uploads: it sends the registry the list of packages the project uses, with their versions. T3 Code doesn't check what is in such a request, so the agent could send something else that way. Turn off **Allow npm audit** to refuse that too; `npm install` works without it.

Allowing all requests needs provider management permission; without it, the notices have no button.

### Network credentials

For a private package index or registry, add a credential under **Network credentials**, in the same places as the allowlist. T3 Code adds it to every request the VM sends to that host, outside the VM, so the agent never holds it. Point the tool at the host without a password (for pip, `--index-url https://pypi.example.com/simple`).

- **PyPI token** sends the token as the password for the user name `__token__`, as PyPI, `twine` and most Python indexes expect.
- **Bearer token** sends `Authorization: Bearer <token>` (GitHub, npm registries, many APIs).
- **User name and password** sends HTTP basic auth (Artifactory, Nexus, GitLab deploy tokens).
- **Custom header** sends a header you name, such as GitLab's `PRIVATE-TOKEN` or an `X-API-Key`.

A project's first own change copies the environment's credentials, secrets included. Removing or renewing one for the environment after that leaves the project's copy in use, so change it in both. On the environment's **Network credentials**, the marker beside the title names the projects with their own.

The host must also be on the allowlist. `*.example.com` covers the names below `example.com`; a credential for an exact name wins over one for a wildcard. A credential replaces any `Authorization` (or header of the same name) the VM sends.

To add the credential, T3 Code decrypts that host's HTTPS: it ends the VM's TLS connection with a certificate from its own certificate authority, which every VM trusts, and makes a new verified connection to the host. VM threads trust that authority through the system certificate store, `SSL_CERT_FILE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS`; a tool with its own fixed list of certificates fails for these hosts only. Hosts without a credential that take all requests stay tunnels T3 Code doesn't decrypt.

T3 Code removes the credential from the headers of the host's answers, but not from their content. A host that writes request headers into a page or error message (some debugging endpoints do) shows it to the VM, so add credentials only for hosts you trust with them.

### When an agent asks for a credential

When a request needs a login the VM lacks, its agent can ask you with a card in the thread. The card names one host and how the credential is sent there. Type it in and press **Give to this VM**, or **Decline**.

T3 Code then adds it to the VM's HTTPS requests to that exact host, as it does with the project's credentials, and [the same limit](#network-credentials) on what the host sends back. The agent only learns that it's there. Everything in the VM can use it on that host, other threads in the same VM too, so give one that allows no more than the task needs. No other VM gets it, not even one the agent starts, and neither does the [project setup](#project-setup).

It lasts until you remove it under **Access → Credentials** or delete the VM or its last thread. Stopping the VM or archiving the thread keeps it.

- Any program in the VM can ask, not only the agent, and the reason on the card is its own words. Go by the host. A name that starts with `xn--`, or has a part that does, can be made to look like another in a browser, so the card shows it as it's written and warns you.
- The host must already be on the allowlist, and a credential of the project always goes first, even one you add later or turned off for this thread. For the project's Git remote the agent needs none.
- An agent can ask only for headers known to carry credentials, such as `Authorization`, `X-API-Key` or `PRIVATE-TOKEN`, because hosts send some others back. For another header, add the credential yourself under [Network credentials](#network-credentials).
- One card at a time can be open in a VM, and five an hour together with VMs its agents start. Cards for a [higher task limit](./subagents.md#when-an-agent-asks-for-a-higher-limit) count too. After you decline, none of them can ask for that host again until you write in one of their threads, or for an hour.
- Answering needs provider management permission. Without it, you see the card but can't answer.

When a turn's request is blocked, the turn shows **Network request blocked** with the host, once per host per turn. **Allow host** opens the project's allowlist with that host filled in; nothing changes until you choose **Add**. For a host that is off because of what you turned off for the thread, it opens the thread's [access](#access) at that host instead. On your phone it always opens the thread's access. When a [download-only host](#download-only-hosts) refused an upload, the notice says so and has **Allow all requests** instead, which changes that host for this thread at once. A notice for a `*.t3.internal` host has no **Allow host**: the agent asked T3 Code's Claude, Git, or tools route for something VM threads can't use.

## Reading other threads

Agents in a VM can read the threads that work in the same VM. They can read others only if you let them, under **Access → Can read**:

- **A thread you hand over.** Find it by title and turn it on. When you mention a thread with `@` that the agent can't read, or paste a link to one, the composer says so, and **Let it read** hands it over. Mentioning it, or its link in a message, isn't enough by itself, and an agent can't hand over anything.
- **Every VM thread of a project**, including ones started later. The project's threads start with the list in **Settings → Projects → (project) → VM access**, or the one in **Settings → VM threads** for all projects. Both are empty until you add projects.

The agent reads the live conversation, with the commands, edits and tool results in it, but can't write in the thread or change it. It doesn't see your attachments, the agent's thinking, or cards that asked for credentials. Anything else in the VM can read these threads too, and send them to the hosts the VM reaches, so hand over only what you'd show an untrusted agent.

Take a thread back with the **×** beside it. That works at once, but what the agent already read stays in its own conversation, and any VM that can read that conversation gets it too. Threads that don't run in a VM and threads on other machines can't be handed over. A [subagent in a VM of its own](./subagents.md#a-subagent-in-its-own-vm) reads the same projects as its parent, but not the threads you handed over, so its parent has to put what matters in the task.

## Include your local changes

When your project folder has commits you haven't pushed or files you haven't committed, a new thread offers to **Include** them and says how many there are, with the names of the first new files: check those for secrets. It's off by default. With it on, the VM starts on what your folder has: the same commit, with the same files still uncommitted, deleted files and new ones included. Ignored files stay out, unless you force-added them to Git: those arrive, but the VM's `git status` doesn't list them. Files you marked with `git update-index --assume-unchanged` or `--skip-worktree` arrive without your changes. Nothing in your project folder changes.

- It works with the branch your folder has checked out, as **Existing branch** or as the base of a **New branch**. Turning it on picks that branch, and picking another turns it off.
- **The commits are pushed when the agent pushes its branch**, since they are part of it. The uncommitted files are pushed only if the agent commits them.
- Only this thread's VM gets them, and those its agent starts for [subagents](./subagents.md#a-subagent-in-its-own-vm). Your other local branches stay invisible to them too.
- The VM gets your folder as it is when you send. If its branch or commit changed, or other files are uncommitted than you were shown, T3 Code refuses and shows what the folder has now, so that you can check it and send again. Edits to files you were shown go along. That also goes for a message that waited on your phone.
- It refuses, and names the files, when there are merge conflicts, changes in submodules or nested repositories, worktrees inside the folder that Git doesn't ignore, files and folders it can't read (ignore such a folder itself, `data/`, not only what is in it), Git LFS files that changed or that are in your unpushed commits, or more than 50 MiB of uncommitted files. If the remote has commits on the branch that your folder doesn't, pull first or start a new branch.
- Until the first push, a VM you [delete](#stop-or-delete-a-vm) starts from the same commits and files again.

Scheduled tasks and threads that agents start always work from the remote.

## Git and pushes

The agent works with your project's Git remote, through T3 Code: it fetches the remote's branches and pushes straight to them, with your Git credentials, which never enter the VM. The remote is `origin`, or the only one the project has. With several and none called `origin`, VM threads can't start; rename one.

- **What you haven't pushed stays with you.** Your local branches and their unpushed commits aren't visible in VMs, not even by name. To hand them to an agent, push them, or [include them](#include-your-local-changes) when you start the thread.
- **Pushes go to the remote first.** T3 Code pushes with your credentials, then your project folder knows the result as `origin/<branch>`, as if you had pushed it yourself: look at it with `git diff main...origin/<branch>` or check it out with `git switch <branch>`. T3 Code never changes your folder's files, nor your own branches unless the project has no remote. If the remote refuses, `git push` fails in the VM and the agent sees why, such as a branch protection rule.
- **Any branch can be pushed**, one per push. Tags and deleting branches are refused with a `T3 Code refused …` message.
- **A force-push has to know what it overwrites.** The agent can rebase and force-push, but if someone else pushed to the branch meanwhile, the push is refused until the agent fetches their commits. After that it can overwrite them.
- **Offline**, or when fetching fails, for example because your SSH key needs a passphrase, the VM gets the branches as last fetched, and the server log says so.
- **Pull requests**: A thread you start with **Work on PR** pushes to the branch the pull request comes from, on the fork when it comes from one. If T3 Code refuses the push because it doesn't know where that is, choose **Work on PR** again. It never pushes to a pull request that comes from its repository's default branch.
- Your repository's hooks run in the VM, for the agent's own commits and pushes, and never on your computer.
- Commits made in the VM use the global Git name and email of the server's user.
- Git LFS files that an agent adds or changes in a VM aren't uploaded to your remote: only the commits arrive there, and whoever checks them out gets an error for the missing files. Add such files from your own machine instead.
- The Git panel, **Commit & push**, and **Create PR** are hidden for VM threads: the agent pushes from its VM.

### Pull requests and CI

If the project's remote is on github.com, agents in its VM threads can use your GitHub sign-in through T3 Code, which keeps it outside the VM. **Forge** in the thread's [**Access**](#access) menu sets how much, and so do **Settings → VM threads** and the project's settings for all their threads:

- **Read**: list the pull requests of the project's repository, and read their description, diff, reviews, comments, checks and CI logs, and wait for the checks.
- **Read + open PRs** (the default): also open a pull request from the thread's branch, once the agent pushed it. The agent writes the title and description, and picks a base among the repository's branches, or a draft. That text counts as yours on GitHub: anyone it mentions is notified, `Fixes #1` closes that issue on merge, issues it names in other repositories show the reference, and bots may act on it. Opening one can also start CI workflows.
- **Off**: none of it. The agent can still push.

A pull request an agent opens is yours on GitHub, and T3 Code links it to the thread. If the branch has an open one already, the agent gets that one, unchanged. Agents in VMs can't comment, review, merge, close, edit, or rerun checks.

Ask an agent to wait for a pull request's checks and it ends its turn. T3 Code [watches the pull request](./source-control.md#linked-pull-requests-and-watching) and wakes the agent, starting its VM if needed, when a check fails or waits for a maintainer's approval, when the checks passed or all finished, when none start, and when the pull request merges or closes. A VM thread's watch doesn't wake it for comments, reviews or merge conflicts, also when you started it. The agent can stop a watch, and so can you, as in any thread.

A change to **Forge** applies to the agent's next call. The VMs its agents start for their [tasks](./subagents.md#delegation-in-a-vm) begin with the same choice, and [lose](#access) what the thread loses.

- If `origin` is your fork, pull requests are listed and opened in the fork, never in the repository it comes from.
- Only the thread's own branch gets a pull request this way. For another branch the agent pushed, open it yourself.
- A VM and those started for its tasks can make 200 of these calls an hour together, and try to open 10 pull requests.
- A VM and those started for its tasks can watch 5 pull requests at once. After 20 wakes since you last wrote in a thread, T3 Code stops its watches and the agent tells you where the work stands.
- If you turn **Forge** off, T3 Code stops the thread's watches at its next check, within minutes, and reads nothing more for them. The agent is told only that the watch ended. A turn already queued with check results still starts.
- When an agent opens a pull request with a command of its own, such as `gh pr create`, T3 Code links it as in any thread, up to 5 from one command, 20 an hour, and 50 open at once for a VM and those started for its tasks. Link more yourself under [**Linked items**](./source-control.md#linked-pull-requests-and-watching).
- After many pushes in a short time, results can take a few minutes longer to reach the agent.
- What others write in a pull request reaches the agent, which could follow it. Choose **Off** if you don't want that.

### Save work without pushing

When the remote can't take the work, because you're offline or can't push there, ask the agent to run `git push -o local-only`. That saves the branch in your project's repository for this thread, so it survives **Delete VM**: a new VM starts from it. Deleting the thread deletes it.

To get at it yourself, run `git for-each-ref refs/t3/vm` in the project folder. The save's name has `local-only` and the branch in it. Then make a branch of it with `git branch <name> <the save's full name>`.

### Projects without a remote

With no remote at all, your project's repository on this computer stands in for one: VMs see its local branches, and pushes update them. A push to a branch that's checked out in your project folder, or in another worktree, is refused. Switch to another branch, and the agent can push again. New branches and the setup use the branch you have checked out as the default.

### T3 Code's own refs in your repository

T3 Code keeps what it fetched, and each thread's work, in your project's repository under `refs/t3`. Branch lists don't show them, but `git log --all` does; use `git log --branches --remotes` to leave them out. `git push --mirror` would publish them, so push with `git push --all` and `git push --tags` instead.

### When a new VM can't get its branch

If a new VM says that T3 Code couldn't get the thread's branch, the branch isn't on the remote. That happens to threads from before F10 Code worked with the remote, when their branch was never pushed. Push it from your project folder with `git push origin <branch>`, then send again.

## Browse and search a VM's files

The files panel, the file picker, content search, and `@` file mentions show the VM's `/workspace`, not your project folder, and opening a file from a VM thread's diff shows it there too. Opening them wakes a hibernated VM, if it can go on from where it was saved: after a change to its settings or an update, it may not. That VM, like a stopped one, isn't started just to show its files: its next turn or terminal starts it. A VM thread has nothing to show before its first turn or terminal creates its VM, or after **Delete VM**, and a new thread set to run in a VM shows no files until then. Files the agent just made can take a few seconds to show up in the file picker.

Files open read-only: to change one, ask the agent. Images, PDFs, video and audio preview, images and PDFs up to 50 MB, and you can save them from the preview. HTML and SVG files show as text, other binary files don't preview, and text files past 1 MB show their first 1 MB. When a file changes while its preview is open, refresh to see the new version. A video or audio file left open for more than an hour can stop loading: retry it and find your place again. A folder shows at most 5,000 entries, and links that lead out of `/workspace` don't open.

File links in the agent's messages and in the VM's terminals open the VM's file in the files panel, and images the agent shows appear as file links. A path outside `/workspace` can only be copied; in a terminal it isn't a link.

## Open a VM's servers

A web server the agent or you start in the VM, such as a dev server, shows up in the thread's **Servers** list. Choose it to open the page beside the conversation, and click, type and see live reloads there. You can also choose **Browser** in the right panel and enter an address like `localhost:5173`, and links to `localhost` in the thread open there too. In a new thread, the browser opens after the first message. Threads that share a VM show the same servers.

On an Android phone, tap **Servers** above the message field, or **Browser** in the menu of the branch button. The page is the same one you see on your computer: it's streamed to the phone, which never opens the address itself. The stream stops while the app is in the background.

- `localhost` means the VM. The page can't reach your computer, your network or other VMs. Of the internet it reaches the thread's [allowed hosts](#network-allowlist), except [download-only](#download-only-hosts) ones, over HTTPS, without your [credentials](#network-credentials), and a change to them applies to pages that are open.
- The page is drawn by a browser on the machine that runs the VM, with none of your profiles, cookies or logins. What a page stores is shared by the tabs of one VM, and gone when the last of them closes.
- Downloads, file uploads, copying out of the page, and sites that ask for a password in a browser prompt don't work.
- A page keeps the VM running while it holds a connection open, as a dev server's live reload does. Any other page lets the VM hibernate, even while you look at it, and wakes it when it next asks the server for something. A page hidden for half a minute loses its connections. Looking again wakes the VM, and a dev server reloads its page. A stopped VM isn't started just to show a page.
- A VM can have 8 tabs open, and 8 VMs can have open tabs at a time. Restarting the server closes them.

The list shows servers found while the VM runs. After a server restart it's empty until the VM wakes, but entering the address still works. Ports 80 and 3128 in the VM belong to F10 Code, so use others.

This needs the [Flatpak](./flatpak.md), or a Linux server with a systemd user session, to limit the browser's memory. Agents can't open these pages themselves. The first page you open downloads that browser from Google, about 130 MB.

## Open a VM in Zed

[Zed](https://zed.dev) can open a VM thread's folder over SSH, so you can read and edit the agent's files with your own editor. Choose **Open VM in Zed** in the thread's details or its menu. Zed opens on the server's computer, so it's offered only from a client there.

It isn't available yet in the [Flatpak](./flatpak.md) or on Linux servers installed with `install.sh` or the `f10code-server` package: they run in their own network, which Zed can't reach.

Zed signs in with your own SSH key:

1. Zed asks whether to trust the VM's host key, once per thread. Accept it.
2. The first time, the VM doesn't know your key yet, so F10 Code shows the keys Zed offered and asks which is yours. A key that's also on your GitHub account (the one signed in under **Source control**) says so. Choose **This is my key**, and Zed opens.

The VM accepts only keys you confirmed, so another app on your computer can't sign in with its own. To check a key without a GitHub match, compare its fingerprint with `ssh-keygen -lf ~/.ssh/id_ed25519.pub`. Confirmed keys are listed in **Settings → VM threads → Open VM threads in Zed**. Removing one ends its open connections.

- Zed treats the VM like any SSH server: its terminal, tasks and language servers run in the VM, and the agent can change what Zed opens. A project starts in Zed's Restricted Mode, which runs none of its settings, tasks or language servers until you trust it.
- Zed copies its remote server into the VM itself. Language servers and formatters it downloads in the VM need their hosts on the [network allowlist](#network-allowlist) (for npm packages, `registry.npmjs.org`), or installing in the [project setup](#project-setup).
- The VM keeps running while Zed is connected. After F10 Code restarts, Zed stops trying to reconnect: choose **Open VM in Zed** again.
- Agent forwarding is off, so your SSH agent never reaches the VM; it only sees your public key.

## Stop or delete a VM

To end everything running in a VM but keep its disk, choose **Stop VM…** from the thread's menu (click the thread title), the sidebar's right-click menu, or the command palette. On a hibernated VM this discards what it saved, so the next turn or terminal starts it fresh instead of resuming it. You can't stop a VM while the agent works in it; stop the turn first.

Archiving a VM thread stops its VM the same way, ending a turn that's still running, and keeps its disk. After you unarchive the thread, the next turn or terminal starts the VM fresh, with the agent's files as it left them.

**Delete VM…**, in the same menus, removes the VM and its disk, so uncommitted or unpushed work in the VM is lost, and credentials you [gave it](#when-an-agent-asks-for-a-credential) are deleted. The conversation stays: the next message or terminal creates a fresh VM from the thread's branch as last pushed, or [saved](#save-work-without-pushing) (before that, from where the thread started), and Claude continues the same conversation. Earlier turns' diffs go with the disk. You can't delete a VM while the agent works in it; stop the turn first. An open terminal on the VM closes.

Deleting the thread deletes its VM as well.

## Not available in VM threads

These features act on files or processes on the host, so web and desktop mark them as not available in VM threads, or hide them:

- Forks and side chats.
- Opening a VM's files in an editor, downloading files that don't [preview](#browse-and-search-a-vms-files), or opening HTML files as pages.
- Devices, and T3 Code's browser tools for the agent. You can [open the VM's servers](#open-a-vms-servers) yourself.
- Git status, branch switching, **Commit & push**, **Create PR**, and opening the thread in an editor other than [Zed](#open-a-vm-in-zed).
- **Move to project…**.
- Uncommitted changes, the whole branch and single commits in the Diff pane, which shows [turns](./diffs.md).
- **Revert files too**, when you edit an earlier message. The conversation goes back, the files don't.

A VM thread's **Files** panel, and its file search, appear once its VM has the thread's branch. A new thread's Git actions also leave out what only worked for threads on your machine.

The agent of a VM thread can't use T3 Code tools other than [those above](#what-a-vm-thread-isolates), or MCP servers you haven't [allowed](#mcp-servers). Its composer offers nothing that points at the host: `@` lists no projects or machines, and only threads that run in VMs, folders can't be added, and a thread you drop on the composer comes in as a copy of its conversation.

The mobile app can change a thread's [access](#access), but VM settings and the other VM controls are on web and desktop. Threads you start from it run in VMs like any other. It shows VM threads without the VM badge. Its **Files** view, `@` search and terminals are the VM's, and like web it offers no commits, pushes or branch switching for them. Editing a VM scheduled task there keeps it a VM task.

## Settings

**Settings → VM threads** applies to one environment or all of them, and changing it needs provider management permission:

- **Require isolation**: VMs never run contained. It turns on by itself the first time the server sees VMs can run isolated; while it's on and they can't, starting a VM fails and **Availability** shows the fix. Turning it off asks for confirmation. Until you turn it off yourself, VMs also don't run contained while the `f10code-vm-launcher` package is installed but doesn't match F10 Code. Either way, a VM that ran isolated never runs contained.
- **Your Claude config in VMs** (on by default): see [Your Claude config](#your-claude-config).
- **Access**: the [network allowlist](#network-allowlist) and [credentials](#network-credentials) for projects without their own, and **MCP servers in VMs** (all off by default, see [MCP servers](#mcp-servers)).
- **Delegated tasks in VMs**: how much agents may [delegate](./subagents.md#delegation-in-a-vm), counted over a VM and the VMs made for its tasks. **Tasks at once** (in their parent's VM; automatic from its memory), **Tasks in new VMs at once** (default 2; 0 turns them off), **Task starts per hour** (default 30) and **Task depth** (default 2). A project can have its own in **Settings → Projects**.
- **vCPUs** (default 4) and **Memory** (default 4096 MiB): per VM, from its next start (a saved VM then starts fresh).
- **Disk size** (default 20 GiB): for new VM disks. A disk takes up only the space the VM has written, and existing VMs keep their size until you delete them.
- **Idle timeout** (default 2 minutes).

The VM that holds an [OpenCode](./providers-opencode.md#where-your-sign-in-is-kept)'s sign-ins isn't a thread's: it takes the memory its threads need, and its disk stays until you sign out or remove that OpenCode.

Each VM's disk is in `vm/threads` in the T3 home folder, or `vm/slots` when it runs isolated, and **Delete VM** frees it; archiving the thread keeps it. When the VM deletes files, their space is freed on the host too. Keep the `vm` folder on one file system: don't move `vm/threads`, `vm/slots` or `vm/images` to another disk with a link.

When a VM fails to start or stops unexpectedly, its folder holds `serial.log` (the VM's console) and `firecracker.log`, and `journalctl --user -u 'f10-vm-*'` shows what systemd saw.

A project's VM threads share a read-only copy of its repository in `vm/layers`, with what its [setup](#project-setup) installed, so a VM's disk holds only the files the agent changes and those that differ on its branch. Once a copy is a week old, new VM threads get a fresh one. A copy is removed when no VM uses it any more. T3 Code also keeps a copy of each VM thread's Claude history in `vm/mirrors`, so the conversation survives **Delete VM**; it's removed with the thread.
