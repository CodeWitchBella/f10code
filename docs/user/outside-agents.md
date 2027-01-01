# Outside agents

Drive F10 Code's threads with scripts on the server's own machine. Other agents, such as Claude Code or Codex in your terminal, can't connect to F10 Code over MCP yet.

## Host scripts (`t3 thread`)

These commands need a server installed with [apt or `install.sh`](./install.md): the Flatpak has no such command. With F10 Code the command is `f10`: read `f10` wherever this page says `t3`.

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider claudeAgent --model claude-opus-5-5
t3 thread settle "$id"
t3 thread list
```

- `--worktree <base-branch>` starts the thread's VM on a new branch based on that branch, tag or commit.
- Pass `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `effort=high`), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away. A running turn keeps its model, and the next turn uses the new one. The provider can only change to another instance of the same agent, and not during a running turn.
- To start a fresh provider session in the same thread, pass `--fresh` to `t3 thread send`. The composer's `/clear` does not work here: `t3 thread send` passes it to the provider as ordinary message text.
- `t3 thread list` shows a thread that asked a question as `needs input`. `t3 thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `t3 thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t3 thread unsettle`.
- `t3 thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. `mcp` covers sends from another thread or a `t3 thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender.
