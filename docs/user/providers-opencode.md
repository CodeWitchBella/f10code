# OpenCode

F10 Code runs [OpenCode](https://opencode.ai) in [VM threads](./vm-threads.md), with your GitHub Copilot or ChatGPT account, an API key, or OpenCode's free models. You don't install anything: F10 Code comes with a fixed version of OpenCode and downloads it once from OpenCode's releases on GitHub, checked against a checksum F10 Code carries. An OpenCode you already have on your computer isn't used, and neither are its sign-ins and settings.

## Add OpenCode

1. Open **Settings → Providers → Add provider**, choose **OpenCode** under **More agents**, then **Add provider**. On mobile, choose **Add provider → ACP Registry**, then OpenCode. The first time, this downloads OpenCode.
2. On OpenCode's page, press **Sign in** and choose an account. OpenCode asks for what it needs in a small terminal: paste an API key, or open the address it shows and enter the code. On a phone, the keys below the terminal stand in for a keyboard's.
3. Choose one of its models in the model picker. Each model's name starts with the account it comes from, such as **GitHub Copilot / …**.

If you leave the page during a sign-in, come back within 30 seconds to go on with it. After that it is cancelled.

## Accounts

| Account        | Sign in with                   |
| -------------- | ------------------------------ |
| GitHub Copilot | A code you enter at github.com |
| ChatGPT        | A code you enter at openai.com |
| OpenAI         | An API key                     |
| Anthropic      | An API key                     |
| Google Gemini  | An API key                     |
| xAI            | An API key                     |
| OpenRouter     | An API key                     |

- **Several accounts**: one OpenCode can be signed in to several of these. ChatGPT and an OpenAI API key are the exception: signing in with one replaces the other. To keep both, or two accounts of the same company, add OpenCode a second time.
- **What a model costs** is up to the account it comes from. Until you choose a model, new threads start with the one OpenCode picks, which can be one you pay for by use. Its pick can change when you add another account. The model picker shows the model a thread will use.
- **Not offered**: Claude subscriptions and Google's AI plans, which F10 Code doesn't pass on to another company's agent, and OpenCode accounts and OpenCode Zen keys, which can bring settings that run code next to your sign-ins. GitHub Enterprise and servers of your own aren't offered yet.
- Whether you may use an account this way is between you and the company you have it with.

If F10 Code can't tell whether OpenCode is signed in, for example because the computer went off during a sign-in, its page says so. Press **Refresh provider status** to look again, or sign out.

### Free models

Turn on **Free models** on OpenCode's page to use the models OpenCode offers without an account. Whoever hosts them may use what you send, so don't use them for code you wouldn't publish. They often refuse when they are busy.

### Where your sign-in is kept

OpenCode runs in a VM of its own, apart from your threads' VMs, and your sign-ins are on that VM's disk, on the computer that runs F10 Code. The files and commands of a thread are in the thread's own VM, which can't read them. All threads that use the same OpenCode share its VM, so to keep two accounts apart from each other, add OpenCode twice.

### Sign out

**Sign out** deletes all sign-ins and API keys of that OpenCode, not only one of them, and stops its running threads. Their history stays. Removing the provider does the same.

The companies aren't told. To end the access there too, remove it in your account with the company: for GitHub Copilot among the [applications](https://github.com/settings/applications) in your GitHub settings, for an API key where you made it.

## In a thread

- **Access**: OpenCode runs with **Full access**. The VM is what keeps it from your computer, so the stricter levels aren't offered.
- **Plan mode** tells OpenCode to plan, and takes away its tools for changing files. It can still change files through the shell, [MCP servers you allow](./vm-threads.md#mcp-servers) and [delegated tasks](./subagents.md#delegation-in-a-vm).
- **Names**: the title and branch name of a thread come from the thread's own model, which costs a request or two of it.
- **Instructions**: the project's `AGENTS.md` or `CLAUDE.md` applies. The project's `opencode.json`, plugins and skills don't.
- **Images**: F10 Code doesn't know which models can read images. One that can't answers without having seen yours.
- **Switching**: from its first message a thread stays with OpenCode. It can change to another OpenCode of yours, and to any of its models.
- **Commit messages, pull request texts and voice transcripts** need Claude or Codex.

What applies to every VM thread is in [VM threads](./vm-threads.md).

## The OpenCode of T3 Code

T3 Code can also run an OpenCode you installed yourself, or connect to an OpenCode server. F10 Code can't: it runs agents only in VMs. A provider for it from T3 Code's settings shows as **Unavailable**. Add OpenCode as described above instead.
