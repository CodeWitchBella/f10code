# Isolation review after rebasing the fork

Another reviewer covers the gateway and remote access (`remote-review.md`). You review the fork's rebased `main` branch for **holes**: ways a VM thread's agent could reach the host, the user's credentials, other threads or projects, or the network beyond the routes the server builds for it. The review is read-only: you change no files and start no servers or VMs.

Your brief gives you the worktree and four refs: `OLD_BASE` (upstream before), `NEW_BASE` (the upstream release now), `RESHAPED` (the branch before the rebase, one commit per area) and `HEAD` (the branch after). Read `docs/internals/18_vm-threads.md` first; its rules are the invariants you check against. Then review two diffs.

## A. Upstream drift: `git diff OLD_BASE NEW_BASE`

Upstream doesn't know VM threads exist, so anything it added that a VM thread can reach is a hole until `HEAD` closes it. For each category, find every hit in the drift and check how `HEAD` handles it:

- **Thread folders.** Server or client code that resolves a thread's working folder (`worktreePath ?? …`, `workspaceRoot`, a cwd taken from a thread) in RPCs, MCP handlers, panels, scripts, git, file, diff or preview features. Each must refuse VM threads: the server follows `refuseInVmThread`, clients use `threadHostCheckout`.
- **Processes.** Spawns tied to a thread (callers of `AgentScope.wrap`, terminals, previews, devices, setup scripts, hooks). For a VM thread they run through the VM handle or not at all.
- **MCP.** New tools stay denied to VM callers. Confirm `VM_THREAD_TOOLS` is unchanged and every new tool registers through the gated path (the global visibility on the HTTP transport and `McpToolAccess.routed`).
- **Providers.** New adapters and Claude adapter changes. A new CLI flag, environment variable, settings file, plugin or skill folder, MCP server, or attachment path given to the agent is excluded or translated in VM mode (`ClaudeVm.ts`), and only adapters whose credential the proxy can serve declare `supportsVmIsolation`.
- **Launch paths.** Code that accepts or rebuilds a workspace strategy, or creates threads (forks, side chats, handoffs, imports, workflows, scheduled tasks, delegation). It routes through `resolveWorkspaceIsolation`, carries `isolation`, and refuses what VM threads can't do.
- **Wire shape.** New members inside unions that VM threads put on the wire (the wire-shape rule in the doc), and new commands that could set or clear `isolation` or change a VM thread's branch.
- **Secrets and rendered pages.** Features that hand an agent a stored or pasted secret, or render HTML, widgets or files an agent wrote: a VM thread's stay out of the host's file system, credentials and app origin.
- **Settings, network and repo content.** New agent-editable settings, new routes or sockets reachable from the guest, new Git hook mechanisms, and anything that lets repository content (`t3.json`, `.claude/`) widen the sandbox.
- **Outbox.** New effect types that touch threads sit on one of the crash-recovery lists, and thread deletion still deletes the VM.

## B. Conflict resolutions

Your brief names a folder with one range-diff per commit (`range-diffs.sh` makes it; the translations' can be skipped). Find VM behaviour the rebase changed: checks dropped or weakened, defaults that now fail open, tests or test cases removed, allowlists changed, code moved without its VM branch. `node .agents/skills/rebase/missing-lines.mjs OLD_BASE RESHAPED` lists each line the branch added that is gone from its file at `HEAD`; account for every one.

## Report

Write one finding per hole to the file you were given: file:line in `HEAD`, the invariant it breaks (doc section), how a VM thread's agent would reach it, and the smallest fix. Mark each **confirmed** (you traced the path) or **plausible**. End with a table listing every category in A and B and what you searched for each; a category with no finding still names its search. Reply with the finding count and the worst finding, under 200 words.
