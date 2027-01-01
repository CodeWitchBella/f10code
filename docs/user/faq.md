# FAQ

## Is T3 Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. T3 Code drives those harnesses through one fast interface; it does not work without at least one installed agent.

F10 Code runs Claude Code, Codex and [OpenCode](./providers-opencode.md) today, in [VMs](./vm-threads.md). The other agents T3 Code supports can't run threads yet. See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use T3 Code instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use the Claude Code or Codex you already have.
- **Remote-first**: Run the server on any box and drive it from anywhere.
- **Native Android app**: Approve steps, review PRs, and steer threads from your phone.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use T3 Code with my Claude Code subscription?

Yes.

## How much does T3 Code cost?

Nothing. You pay your own model/agent providers. Devices connect to your computer directly.

## Can I fork or redistribute T3 Code?

Yes, for the source code. The [MIT License](https://github.com/pingdotgg/t3code/blob/main/LICENSE) covers source code only—not T3 Code's trademarks, name, wordmark, logos, or icons. Any public fork or build must use its own branding and clearly state that it is unofficial and not affiliated with T3 Tools, Inc. See [TRADEMARK.md](https://github.com/pingdotgg/t3code/blob/main/TRADEMARK.md).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in T3 Code drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update T3 Code](./updating.md) on the machine running your agents.

## How do I use T3 Code remotely?

Your agents run wherever the T3 Code server runs (desktop, server, or VPS). Set up remote access on that machine and pair your other devices with it. See [Remote access](./remote-access.md).

## How do I use T3 Code on my phone?

[Install the Android app](./install.md#android-app) and connect it to your computer with a pairing link. There is no iPhone app; use the [web app](./remote-access-encrypted.md#web-app) there. The phone is a remote control—your host computer runs the agents and must stay on. See [Remote access](./remote-access.md).

## Why does a machine keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause.

## Will I get banned for using my subscription?

F10 Code runs agents with your own account, and isn't made or endorsed by the companies behind them. Whether you may use your account this way is between you and that company, so check its terms. That goes for each account you sign [OpenCode](./providers-opencode.md#accounts) in with, too.

## Can I add a bunch of accounts for one provider?

T3 Code intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), T3 Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. For an API key, add another provider instance in **Settings → Providers** (your subscription setup stays untouched). For OpenRouter, sign [OpenCode](./providers-opencode.md#accounts) in with an OpenRouter key: Claude and Codex threads can't use it, or another endpoint. See [Providers](./install.md#providers).

## Does T3 Code support local models?

No. T3 Code focuses on frontier coding agents.

## Does my code go to T3 servers?

No. Code and prompts go directly from your machine to your chosen provider.

F10 Code sends no usage data either. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Branches → Worktree cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on Android, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

F10 Code runs on Linux only: the desktop app and the server. From other systems you can use its [web app](./remote-access-encrypted.md#web-app) to reach a Linux computer. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (`claude auth login`) and set **Command** in **Settings → Providers** if needed.
