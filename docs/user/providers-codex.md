# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

In F10 Code, Codex runs only in [VMs](./vm-threads.md), and some of what this page describes works differently there: see [Codex in VM threads](#codex-in-vm-threads).

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or select Codex in **Settings → Providers** and choose **Sign in**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Choose **Use API key** instead of **Sign in** and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, set **Command** or **Config folder** in a Codex provider's settings. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Codex in VM threads

Each VM thread runs its own Codex, of a version that comes with T3 Code. It doesn't matter which version the CLI on your environment has, as long as it can sign in: T3 Code uses that one only for your login, the list of models, your limits, and short texts such as commit messages. It never works on your code there, and never runs in a project's folder. The newest models show only once that CLI knows them, so update it if one is missing.

- **Sign-in**: all three ways work, the CLI's ChatGPT login, an API key, and a [ChatGPT account](#connect-a-chatgpt-account). Your login never enters the VM. A login that Codex keeps in your system's keyring can't be used; set `cli_auth_credentials_store = "file"` in Codex's `config.toml` and sign in again. With `"auto"`, Codex can move its login there on its own. A login given in the `CODEX_ACCESS_TOKEN` variable can't be used either. Through an [encrypted connection](./remote-access-encrypted.md), sign-in shows a code to enter at OpenAI.
- **What is refused**: a custom endpoint or model provider, a ChatGPT workspace that needs its requests sent to a region or that applies a managed policy to Codex. The thread says which. Use another account for it.
- **Access**: Codex runs with **Full access** in a VM. The VM is what keeps it from your computer, so the stricter levels aren't offered.
- **Your configuration**: the VM gets nothing from your `~/.codex`: no `config.toml`, `AGENTS.md`, skills, plugins or MCP servers. The project's own `AGENTS.md` and skills come with the clone. [MCP servers you allow in VM threads](./vm-threads.md#mcp-servers) work. **Command**, **Launch arguments** and environment variables of the instance don't reach the VM.
- **Web search**: Codex searches at OpenAI, not from the VM. The project's [network allowlist](./vm-threads.md#network-allowlist) doesn't limit it, so a search can carry what the agent read to OpenAI and to the search, and bring back text from any website.
- **Not available**: image generation, apps connected to ChatGPT, plugins such as Sound, the Chrome extension, and `/feedback`.
- **Switching**: from its first message a thread stays with Codex, or with [Claude](./providers-claude.md). It can change to another instance of the same agent. [Delegated tasks](./subagents.md#delegation-in-a-vm) use the thread's own instance too.

### What Codex becomes the default for

Once you sign in to Codex, these can start using it, even if you worked only with Claude before:

- **New threads and scheduled tasks**, when **Model** under **New threads** in Settings and the project's own are both unset, and you haven't used another model yet. To stay with Claude, set **Model** there to one of Claude's, or choose it in the thread or task.
- **Commit messages, pull request texts and voice transcripts**, as **Settings → Threads → Text generation model** starts out as a Codex model. Choose one of Claude's there to change it. Codex gets no tools for these texts, works in an empty folder on your environment, and doesn't see your own `AGENTS.md`, skills, or the `developer_instructions` in your `config.toml`. The ones in the instance's **Launch arguments** do apply.

A Codex that can't be used here is left out of all of these: one that isn't installed or signed in, whose check failed, that keeps its login in the system's keyring, or that is too old. If you have another agent that works, T3 Code uses that one instead, also for new threads when the default you saved is the one that doesn't work.

If you chose the text generation model yourself, a failed check doesn't switch it: the text fails and says why, so your changes don't go to another company. T3 Code still switches when that agent isn't installed, is signed out or turned off, or has reached its limit.

## Use multiple accounts

Configure multiple CLI logins with an **account folder** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

## Connect a ChatGPT account

T3 Code can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **ChatGPT account**. On mobile, choose **ChatGPT** in **Add provider**. Connections you made earlier keep working as before.

- **Usage limits**: T3 Code cannot show 5-hour and weekly limits for this connection. **Manage usage** opens shared usage and credits in ChatGPT. Use a Codex CLI subscription sign-in to see limits in T3 Code.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Signing out stops running threads while preserving history.

## Features and options

- Choose **Persistent** under **Reasoning** in the model picker to let Codex work longer on a task. This can use up your limits faster. Choose another level to turn it off. Only models and accounts that offer Persistent show it.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- To generate audio, type `$sound` in a Codex thread, select **Sound**, and describe the clip. Try “Make a five-second stereo loop of rain falling on a tent.” T3 Code saves the WAV in the thread. Open it to play or download it. The Sound plugin must be installed and enabled for the Codex account on that environment.
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
