# Welcome page

The Welcome page runs on a fresh local installation to help you verify an agent, optionally import existing projects, and connect the mobile app. Only one ready agent is required to start.

- Reopen it anytime from **Settings → About → Welcome page → Open**.
- To import more projects later, open **Settings → Projects → Import projects**. It scans the environment shown there and opens the full project list; pick another environment in Settings to import from it.
- The hosted web app skips this page and shows how to pair it with your computer instead.

## Agents

Agents run only in VMs, and only Claude, Codex and [OpenCode](./providers-opencode.md) run there. OpenCode is under **Add more agents**, where **Add** opens its setup in Settings. The other agents there are listed as not supported.

**Set up** walks you through numbered steps:

1. **Install**: Installs the official CLI with the vendor's own installer. **Show command** shows what runs. Skipped when the CLI is already installed.
2. **Sign in**: Press **Open** to open the vendor's sign-in page in a new tab. Nothing opens until you press it.
3. **Paste the code**: When the page shows a code, paste it and press **Finish**. On the same computer the page finishes the sign-in by itself, so there is no third step.

**Other ways to sign in** lists other methods, such as an API key. **Cancel** stops the agent's install or sign-in.

- **Outdated**: **Update** opens the agent's page in **Settings → Providers**.
- **From a chat**: When an agent is not installed or not signed in, its banner offers **Set up**, which opens this page with that agent's setup started.

Projects and the phone open once one agent is ready. Click **Start** then, or **Start without an agent** to enter the app immediately.

To use agents only on other computers, skip the setup here: click **Start without an agent**, then add those computers in **Settings → Environments**.

## VMs

Agents run only in [VMs](./vm-threads.md), so set this up first. **VMs** shows whether this computer can start them now and, if not, what to install or fix. **More VM settings** opens **Settings → VM threads**.

## Phone

Use this computer's agents from an Android phone:

1. Scan the QR code with your phone and [install the app](./install.md#android-app).
2. Press **Open Sharing & access** and [turn on encrypted connections](./remote-access-encrypted.md#turn-it-on).
3. [Create a pairing link](./remote-access-encrypted.md#pair-a-device) and scan its QR code in the app.

The section needs permission to manage this computer's authorized clients, and is hidden when your organization's policy blocks other devices.

## Privacy

F10 Code loads a few things that are nice to have, such as website icons. The Welcome page links to the setting that turns them off; see [Non-essential connections](./telemetry.md#non-essential-connections).

## Projects

T3 Code scans directories used by Claude Code and Codex. After you press **Find my projects**, the Welcome page remembers that choice on this device until setup is finished.

Git repositories active in the last 30 days with at least three conversations are pre-selected (excluding already-added projects, Codex scratch directories, and `Downloads`). Use **Review all** to customize the selection. Only the projects are added, not their conversations: those ran on your machine, and agents run only in VMs.
