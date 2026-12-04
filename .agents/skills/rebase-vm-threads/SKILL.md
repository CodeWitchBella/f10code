---
name: rebase-vm-threads
description: Rebase the fork's vm-threads branch onto upstream main, then re-prove VM isolation (independent subagent review plus vm:prove) before force-pushing.
disable-model-invocation: true
---

# Rebase vm-threads

`vm-threads` is a fork-only branch that adds VM-isolated threads to upstream T3 Code; `docs/internals/18_vm-threads.md` is its maintainer summary. A **hole** is any way a VM thread's agent can reach the host, the user's credentials, other threads or projects, or the network beyond the routes the server builds for it.

Upstream **drift** is the main risk. Upstream doesn't know VM threads exist, so every new feature that reads a thread's folder, starts a process, or adds an MCP tool is a hole until the branch closes it, and a clean merge says nothing about that. The rebase is done when the branch sits on upstream `main`, checks are green, an independent reviewer finds no hole, and `vm:prove` passes.

## 1. Pin the refs

Fetch upstream `main` (the remote pointing at `pingdotgg/t3code`) and the fork's `vm-threads` (the remote `vm-threads` tracks). Local `vm-threads` must equal the fork's copy; if they differ, stop and ask the user. Record:

- `OLD_BASE`: `git merge-base vm-threads <upstream>/main`
- `NEW_BASE`: `<upstream>/main`
- `FORK_TIP`: the fork's `vm-threads` commit, for the push lease
- `BACKUP`: a local tag `vm-threads-pre-rebase-<YYYY-MM-DD>` on the current tip, the rollback and the reviewer's reference

Done when all four are recorded and you know how far upstream moved (`git log --oneline OLD_BASE..NEW_BASE | wc -l`).

## 2. Rebase in a worktree

Create `git worktree add ../t3code-vm-rebase -b vm-threads-rebase vm-threads` next to the user's checkout, so their checkout and anything running from it keep the old branch. Run `vp i` there, then `git -c rerere.enabled=true rebase NEW_BASE`.

Resolve each conflict by keeping upstream's change and re-applying the VM behaviour on top of it. VM checks, `isolation` fields, fail-closed branches and their tests always survive the resolution. When upstream restructured the code, re-implement the VM change on the new structure (read the original commit with `git show`) instead of forcing the old text in. Some files have their own resolution:

- `pnpm-lock.yaml`: take upstream's, then `vp i`.
- `apps/server/src/provider/agentContextBudget.json`: set it to the values its test reports as measured.
- Translation catalogs (`apps/*/src/i18n/translations/*.json`): keys are hashes of the English text and the translations are hand-written, so keep both sides' entries. Then run `vp run i18n:generate` in each app whose catalogs conflicted and `vp run i18n:check`, and re-translate any VM string that fell back to English.

Done when the rebase has finished and `git range-diff OLD_BASE..BACKUP NEW_BASE..HEAD` shows every branch commit carried over, none dropped or emptied without a reason you can state.

## 3. Checks

Run `vp i`, then `vp run check:changed NEW_BASE` (it covers the whole branch), then `vp test run packages/vm-firecracker` on this KVM host so the VM-booting tests run too.

Done when everything passes, or each failure also fails on `NEW_BASE` alone (show it).

## 4. Isolation review

Start a fresh general-purpose subagent, so its read isn't anchored on your conflict resolutions. Brief it with pointers only: read `.agents/skills/rebase-vm-threads/isolation-review.md`, then review the worktree with `OLD_BASE`, `NEW_BASE`, `BACKUP` and `HEAD` filled in, writing its findings to a file outside the repo whose path you give it.

Fix every finding with a test that fails before the fix. For a finding you judge false, write down why. Then send the same reviewer your fixes and reasons and have it recheck each finding.

Done when the reviewer agrees every finding is fixed or false.

## 5. Prove

Run `vp run vm:image` (it rebuilds only what changed, such as a new Claude CLI version from an SDK bump), then `vp run vm:prove --claude-instance <id>` with a signed-in Claude instance. Ask the user which instance if the default `claudeAgent` isn't signed in.

Done when `vm:prove` exits 0.

## 6. Land

Show the user a summary: how far upstream moved, each conflict and how you resolved it, the review's findings and fixes, and the `vm:prove` result. Rewriting the fork needs the user's yes. Then:

1. Move `vm-threads` to the rebased tip. If a checkout has `vm-threads` checked out, confirm it is clean and run `git reset --keep vm-threads-rebase` there; otherwise `git branch -f vm-threads vm-threads-rebase`. Tell the user to restart anything running from that checkout.
2. `git push --force-with-lease=vm-threads:FORK_TIP <fork remote> vm-threads`.
3. Remove the worktree and the `vm-threads-rebase` branch. Keep `BACKUP` until the user drops it.
