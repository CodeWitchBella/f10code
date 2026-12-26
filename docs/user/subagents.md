# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

F10 Code runs agents in [VM threads](./vm-threads.md), and there an agent delegates [within its own VM](#delegation-in-a-vm).

## Two kinds of subagents

| Type                         | How it starts                                                           | Interactive?                                | Where approvals go                                       |
| ---------------------------- | ----------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another model)           | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, Antigravity, fx, or Pi | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Delegation in a VM

A delegated subagent works in the same VM as the thread that started it, on the same Claude instance and with the same [access](./vm-threads.md#access). The agent picks where:

- **Shared folder**: the parent's own `/workspace`, uncommitted changes included. Good for reading and for one change at a time. Every thread there sees and changes the same files, so each one's diffs can include the others' changes, and you can't restore files by rewinding while another thread works there.
- **Its own worktree**: a separate folder in the VM with a branch of its own, from the parent's last commit. The subagent commits and pushes that branch itself, for example for a pull request per task. Files Git ignores, such as `node_modules`, aren't in it, so the subagent installs what it needs.

The subagent's details say which one it is. Ask for it in your prompt if it matters: "delegate these three fixes, each on its own branch".

T3 Code limits what agents start in one VM: as many delegated tasks at once as its memory is meant for (3 with the default 4096 MiB, one more for each further GiB, 8 at most), 30 an hour, and a subagent's own subagents can't delegate further. An agent that reaches a limit is told so. For more at once, raise **Memory** in [**Settings → VM threads**](./vm-threads.md#settings).

The VM keeps running while a subagent works, also after the parent's turn has ended; the result starts the parent's next turn. Deleting a subagent's thread removes its worktree, unless that has uncommitted changes: then it stays in the VM. The branch stays either way. **Delete VM** removes all of them, with anything not pushed, and a subagent you message again gets a new worktree from its branch as last pushed.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
