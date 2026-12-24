# Projects with several repositories

> Agents run only in [VMs](./vm-threads.md), and a VM gets only the project folder's own repository. A project folder that isn't a Git repository can't start threads.

A single T3 Code project can span multiple Git repositories so one thread can read and edit all of them. This supports:

- A plain folder containing multiple repositories (e.g. `shop/api` and `shop/web`)
- A repository paired with external sibling repositories anywhere on disk
- A repository with Git submodules

The project folder itself does not need to be a Git repository.

## Discovery and configuration

T3 Code automatically discovers every Git repository inside the project folder—one level down, plus one level deeper inside non-repo folders (such as `src/` or `packages/`). Cloned or deleted repos update automatically; worktrees of other repos are ignored. View covered repos in **Settings → Projects → Repositories**.

- **Add external folders**: Use **Add folder** in **Settings → Projects → Repositories** (web/desktop), import entries from a `.code-workspace` file (web/desktop/mobile), or run `t3 project add <path> --track <folder>`. Added folders are per machine (up to 128 folders per project); removing one never deletes files.
- **Ignore a repository**: Add relative paths to `t3.json` in the project folder (applies on every machine):

```json
{
  "ignoreRepositories": ["vendor/big"]
}
```

- **Submodules**: Checked out automatically when creating a worktree, once `git submodule init` has run for them in the project folder (a clone with `--recurse-submodules` does that). If checkout fails, run `git submodule update --init` in the thread folder. Modified submodules appear as their own repository for diffs and Git actions, while the parent shows the updated pin.

## Review, commit, and open pull requests

- **Turn diffs**: Each turn groups changed files by repository. In the Diff pane (web/desktop), **Uncommitted**, **Changes**, and **Commits** read one repository at a time via the repository picker. See [Review turn changes](./source-control.md#review-turn-changes).
- To commit, push, or open a PR on web and desktop, [turn on Git actions](./source-control.md#show-git-actions) and expand a repository. If the list is hidden, turn on **Repositories** too. On mobile, open **Git controls**. Use **Other repositories…** to include untouched repos. PRs link under their own repository.

## Worktree threads

New threads run in VMs and don't get a folder like this. Threads that ran on your machine keep theirs: a thread folder matching the project layout, with a worktree on the thread's branch for each selected repository. You can still add more repositories to it from **Other repositories…** (web/desktop) or the mobile Git sheet.

### Custom worktree layout

T3 Code's `worktreeLayout` commands in `t3.json` don't run: project commands run only in VMs, and a VM doesn't get a folder like this. An approval you gave earlier changes nothing.

Folders that such a command made stay on disk, and storage cleanup lists them as kept. To remove one:

1. If `t3.json` has a `worktreeLayout.remove` command, run it in the project folder. It expects `T3_WORKTREE_ROOT` (the folder), `T3_WORKTREE_PROJECT_PATH` (the project inside it), `T3_WORKTREE_BRANCH` and `T3_PROJECT_ROOT`.
2. Delete the folder.
3. Run `git worktree prune` in each of the project's repositories.

## Rewind and limits

- **Rewind**: Restores every repository with an earlier snapshot. Plain-folder files outside repositories and repositories with no earlier snapshot keep their current contents (the rewind reports any skipped repos).
- **Limits**: Git actions run one repository at a time; only the project folder's `t3.json` is read; the Diff pane repository picker and plain-folder base branch field are web/desktop only.
