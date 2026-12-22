# Welcome page

The Welcome page runs on a fresh local installation to help you verify an agent, optionally import existing projects, and connect the mobile app. Only one ready agent is required to start.

- Reopen it anytime from **Settings → About → Welcome page → Open**.
- To import more projects later, open **Settings → Projects → Import projects**. It scans the environment shown there and opens the full project list; pick another environment in Settings to import from it.
- Hosted `app.t3.codes` skips this page and shows how to pair it with your computer instead.

## Agents

Claude Code, Codex, and Antigravity are always listed first. Other agents on the computer follow, then **Add more agents** for everything else. In the [Flatpak](./flatpak.md), which runs only Claude, the others are listed there as not supported.

**Set up** opens one agent and walks you through numbered steps. Only one agent is open at a time.

1. **Install**: Installs the official CLI with the vendor's own installer. **Show command** shows what runs. Skipped when the CLI is already installed.
2. **Sign in**: Press **Open** to open the vendor's sign-in page in a new tab. Nothing opens until you press it.
3. **Paste the code**: When the page shows a code, paste it and press **Finish**. On the same computer the page finishes the sign-in by itself, so there is no third step.

Codex on another device shows a code instead: copy it, then enter it on the page that **Open** shows. **Other ways to sign in** lists other methods, such as an API key, and a terminal. **Cancel** stops the agent's install or sign-in.

- **Set up all**: Installs every agent that is not ready at the same time, then opens them one by one. When one is ready, the next one opens.
- **Older servers**: When the computer cannot install or sign in for you, the step opens a terminal with the command typed in.
- **Outdated or other agents**: **Update** or selecting the agent opens its page in **Settings → Providers**. **Browse** opens the ACP Registry.
- **Desktop CLI**: Click **Add to PATH** if the `t3` command isn't yet on your shell `PATH`.
- **From a chat**: When an agent is not installed or not signed in, its banner offers **Set up**, which opens this page with that agent's setup started.

Projects and the phone open once one agent is ready. Click **Start** then, or **Start without an agent** to enter the app immediately.

## VMs

Agents run only in [VMs](./vm-threads.md), so set this up first. **VMs** shows whether this computer can start them now and, if not, what to install or fix. **More VM settings** opens **Settings → VM threads**.

## Phone

The F10 Code mobile app isn't published yet. If you built it yourself, pair it with this computer:

1. Press **Open Sharing & access**. Your phone must be able to reach this computer over the network: in the desktop app, turn on **Network access** there, which restarts the app. If you started the server from a terminal, start it with `--lan`.
2. Under **Authorized clients**, press **Create link** to show its QR code. Close Settings to get back to the Welcome page.
3. In the mobile app, choose **Add environment** and scan that code.

The section needs permission to manage this computer's authorized clients, and is hidden when your organization's policy blocks other devices. For access away from your network, see [Remote access](./remote-access.md).

## Projects

T3 Code scans directories used by Claude Code, Codex, and Pi (turn on Pi under **Add more agents** to include Pi's folders). After you press **Find my projects**, the Welcome page remembers that choice on this device until setup is finished.

Git repositories active in the last 30 days with at least three conversations are pre-selected (excluding already-added projects, Codex scratch directories, and `Downloads`). Use **Review all** to customize the selection. Only the projects are added, not their conversations: those ran on your machine, and agents run only in VMs.
