# Project configuration (`t3.json`) and actions

Check a `t3.json` file into your repository root to share project actions (setup, dev, test, and cleanup scripts), the default workspace, icons, and multi-repo settings with everyone opening the repo in T3 Code.

What VM threads need installed goes in another file, `.f10code.yaml`: see [Project setup](./vm-threads.md#project-setup).

## Inheritance order

Settings that `t3.json` can declare resolve in this order (first non-inherited value wins):

1. **Project override** in Settings
2. **Environment setting** in Settings
3. **`t3.json`** in the repository
4. **Built-in default**

## Schema reference

Add `"$schema": "https://t3.codes/schema/t3.json"` for editor autocomplete and validation:

```json
{
  "$schema": "https://t3.codes/schema/t3.json",
  "iconPath": "assets/logo.svg",
  "defaultThreadEnvMode": "worktree",
  "ignoreRepositories": ["vendor/big"],
  "scripts": [
    {
      "name": "Setup",
      "command": "pnpm install",
      "icon": "configure",
      "runOnWorktreeCreate": true,
      "async": false
    },
    {
      "name": "Dev",
      "command": "pnpm dev",
      "icon": "play",
      "previewUrl": "http://localhost:3000",
      "autoOpenPreview": true,
      "stopOnSettle": true
    },
    {
      "name": "Clean",
      "command": "cargo clean",
      "icon": "build",
      "runOnSettle": true
    }
  ]
}
```

### Top-level fields

| Field                        | Values / Description                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------- |
| `iconPath`                   | Workspace-relative path to a project icon (checked before auto-detected icons).          |
| `defaultThreadEnvMode`       | Where new threads work: `"worktree"` for a new branch, `"local"` for an existing one.    |
| `worktreeSubmodules`         | Accepted, but without effect: a VM starts without submodules.                            |
| `worktreeSparsePatternsPath` | Accepted, but without effect: a VM has the whole branch.                                 |
| `ignoreRepositories`         | Repo-relative paths to exclude in [multi-repo projects](./multi-repo-projects.md).       |
| `worktreeLayout`             | Accepted, but its commands [never run](./multi-repo-projects.md#custom-worktree-layout). |
| `scripts`                    | Up to 50 project actions (see below).                                                    |

## Project actions (`scripts`)

Import `t3.json` scripts or define local actions in **Settings → Projects → Actions** (run them from the thread details panel, command palette, or [keybindings](./keybindings.md) via `script.<id>.run`).

| Field                 | Description                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | Display name in the actions menu.                                                                                                                                     |
| `command`             | Shell command run in a T3 terminal at the project root.                                                                                                               |
| `icon`                | `"play"` (default), `"test"`, `"lint"`, `"configure"`, `"build"`, or `"debug"`.                                                                                       |
| `runOnWorktreeCreate` | Runs in a new thread's VM before the agent's first turn. See [Actions that run by themselves](./vm-threads.md#actions-that-run-by-themselves).                        |
| `async`               | For `runOnWorktreeCreate` only: `true` (default) starts the agent immediately; `false` waits for the script to finish first, and doesn't start the agent if it fails. |
| `stopOnSettle`        | Stops this action's terminal and child processes when its thread settles.                                                                                             |
| `runOnSettle`         | Runs in the thread's VM whenever the thread settles, for up to 5 minutes. Settle scripts run one at a time across the server.                                         |
| `previewUrl`          | Opens this URL in the in-app browser when the script runs (desktop only).                                                                                             |
| `autoOpenPreview`     | Automatically opens the browser panel at `previewUrl` on script start.                                                                                                |

> Note: In multi-repo projects, only the project folder's `t3.json` is read—nested repo `t3.json` files are ignored.
