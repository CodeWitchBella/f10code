# Subagents and delegation

T3 Code supports running parallel agents—either spawned natively by a provider or delegated through T3 Code's orchestration tools—so a parent thread can split up research, implementation, or reviews across models, worktrees, or machines.

F10 Code runs agents in [VM threads](./vm-threads.md), and there an agent delegates [within its own VM or to a new one](#delegation-in-a-vm).

## Two kinds of subagents

| Type                         | How it starts                                                                           | Interactive?                                | Where approvals go                                       |
| ---------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------- |
| **T3-delegated subagent**    | Agent calls `delegate_task` (supports choosing another model)                           | Yes—has its own composer                    | In the child thread (and surfaced via parent)            |
| **Provider-native subagent** | Spawned internally by Claude, Codex, Grok Build, GitHub Copilot, Antigravity, fx, or Pi | Read-only—message the parent thread instead | Bubbles up to the parent thread with the subagent's name |

> Tip: Type `@` and part of a model name (such as `@opus` or `@opus:opencode`) in your prompt to tell the agent which model to delegate to without changing the current thread's model.

## Delegation in a VM

A delegated subagent runs on the same provider instance as the thread that started it, so Claude can't delegate to Codex there, nor Codex to Claude, and by default in the same VM. The agent picks where:

- **Shared folder**: the parent's own `/workspace`, uncommitted changes included. Good for reading and for one change at a time. Every thread there sees and changes the same files, so each one's diffs can include the others' changes, and you can't restore files by rewinding while another thread works there.
- **Its own worktree**: a separate folder in the VM with a branch of its own, from the parent's last commit. The subagent commits to that branch or pushes it only if its task says so, so ask for that in your prompt, for example for a pull request per task. Files Git ignores, such as `node_modules`, aren't in it, so the subagent installs what it needs.
- **Its own VM**: a new VM with a branch of its own, for work that needs its own processes, ports, memory or installed packages. See [below](#a-subagent-in-its-own-vm).

The subagent's details say which one it is. Ask for it in your prompt if it matters: "delegate these three fixes, each on its own branch".

T3 Code limits what agents delegate:

- how many tasks run at once in their parent's VM: automatic, from the VM's memory. 3 with the default 4096 MiB, one more for each further GiB, 8 at most.
- how many tasks run at once in VMs of their own: 2.
- how many tasks and follow-up messages agents start in an hour: 30.
- how many levels deep tasks go: 2, so a subagent's own subagents can't delegate further.

The agents in a VM and in all VMs made for their tasks share these limits. Your own messages don't count. An agent that reaches a limit is told so. Change them in [**Settings → VM threads**](./vm-threads.md#settings), or for one project in **Settings → Projects**; they apply to the next task. Agents can't change them, but they can ask you for more.

If a subagent asks a question, its parent answers when it knows the answer from your task, and otherwise asks you. You can also answer in the subagent's thread yourself. Permission requests always wait for you.

The VM keeps running while a subagent works, also after the parent's turn has ended; the result starts the parent's next turn. **Delete VM** removes the worktrees of all its threads, with anything not pushed, and a subagent you message again gets a new worktree from its branch as last pushed.

### When an agent asks for a higher limit

An agent that plans more tasks than the limits allow can ask you with a card in the thread, before it starts. It can ask for more tasks at once in one VM, more starts an hour, or both. The card shows each limit as it is now and what the agent wants. Change the number or choose **No limit**, then press **Allow**, or **Decline**. Only you can choose **No limit**.

- What you allow counts for the thread's VM and all VMs made for its tasks. It may be more than the settings allow, and it lasts, also after a restart, until you end it or delete the last of those threads.
- To see or end it, open the thread's [**Access**](./vm-threads.md#access) (**VM access** on your phone). The thread's menu has it as **Raised task limits** in the app without that screen. Ending it stops no running task; the next one starts under the limits in the settings.
- Everything else still applies: how deep tasks go, how many VMs there are, and each VM's memory. Many tasks at once in one VM can run it out of memory.
- Any program in the VM can ask, and the reason on the card is its own words. The current limits on the card are T3 Code's own.
- After you decline, no agent in these VMs can ask for more until you write in one of their threads.
- Answering and ending need provider management permission.

### A subagent in its own VM

- **Files**: it starts from its parent's files as they are, with commits that aren't pushed and changes that aren't committed. Files Git ignores aren't in it. When it finishes, its parent is told what it changed and can fetch that, and a later message from the parent brings the parent's changes along the same way. Neither agent's files change until it takes them over. None of this goes to your remote, but commits the parent hasn't pushed are part of the subagent's branch, so they go there if the subagent pushes it.
- **Access**: it starts with a copy of the choices made for its parent's VM, so it can reach no more than its parent. Threads you [handed over](./vm-threads.md#reading-other-threads) to the parent's VM aren't in the copy. What the parent's VM loses after that, the subagent's loses too. What you add to the parent's doesn't reach it: add it in the subagent's own **Access**.
- **Reach**: the parent can check, message and cancel it, and sees its answers and files, and can answer its questions. The subagent can't reach the parent's VM, and it can read the parent's conversation only if you [let it](./vm-threads.md#reading-other-threads).
- **Memory and disk**: the VM hibernates a few minutes after the subagent finishes, and its disk stays until you delete the subagent's thread or its VM. Once ten such VMs are kept (five for each one that may run at once), agents can't start another until you delete some.
- **Stop and delete**: **Stop** on the parent also stops the subagent's turn. **Stop VM**, **Delete VM** and **Force stop** act on one VM only. Deleting the parent's thread deletes its subagents' threads too, and with them their VMs and everything in those that isn't pushed.

### Delete a subagent's thread

Deleting the thread of a subagent with its own VM deletes that VM, with everything in it that isn't pushed.

For a subagent in its parent's VM, it deletes the subagent's worktree there, with any files Git ignores there. T3 Code keeps the worktree if it has work that is on no branch: uncommitted changes, commits outside every branch and tag, or a rebase or merge that hasn't ended. It also stays with another Git worktree inside it, which some agents make for themselves. A commit you replaced or reset away isn't looked for. A notice in the parent's thread then says where the folder is and how to get the work or delete it. The subagent's branch stays either way. Only when no other thread works in the VM does all of it go, with everything not pushed.

## Follow and manage subagents

- Expand the work duration and select a subagent to see its timeline. Use **Show more** to reveal the remaining agents in place and **Show less** to shorten the list. On mobile, tap the agent count beside the collapsed duration to open **Agents**.
- **Side panel vs. main view**: On web and desktop, subagents open as a tab in the right panel by default (`Cmd`/`Ctrl`-click or middle-click opens in the main view). Change the default in **Settings → Chat → Open subagents and side chats in**.
- **Stopping & archiving**: Pressing **Stop** on a parent thread also stops its delegated subagents. Wait for or cancel active delegated tasks before archiving the parent thread.
- **Permissions**: A delegated subagent can never exceed its parent thread's [permission mode](./permission-modes.md).
- **PR watching**: Subagents cannot watch pull requests—the parent thread watches PRs instead.
