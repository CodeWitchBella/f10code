# CLI reference (`t3`)

The `t3` command runs and manages T3 Code servers, background services, remote access, threads, workflows, and diagnostics. Run `t3 --help` or `t3 <command> --help` for full flags.

See [Install T3 Code](./install.md#command-line) for installation. With F10 Code the command is `f10`: read `f10` wherever this page says `t3`.

## Running and connecting

| Command                  | Description                                                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `t3 start` | Start a foreground server and open the web app (optionally in a project directory). On Linux, it opens no web app: connect from another device.                                                     |
| `t3 serve`               | Start the server without opening a browser (`--base-dir`; on macOS and Windows also `--lan`, `--tailscale-serve`, `--host`, `--port`).                                                              |
| `t3 app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                                                                                    |
| `t3 up`                  | Interactive setup of the background service (`--yes`), and of LAN access on macOS and Windows (`--lan`, `--no-lan`).                                                                                |
| `t3 status`              | Show how other devices can reach this host (`--json`).                                                                                                                                              |
| `t3 pair`                | Generate a one-time pairing URL / QR code (`--scope <scope>`; on macOS and Windows also `--tailscale`). On Linux, [set up remote access](./remote-access-encrypted.md#set-up-a-linux-server) first. |

## Background service and updates

| Command               | Description                                                                                                                                         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `t3 update [version]` | Update `t3` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`). With apt's server, use apt.                                        |
| `t3 install`          | Install this version as the `t3` command. To install the background service, run `t3 service install`.                                              |
| `t3 uninstall`        | Remove the launcher, background service, and downloaded versions (keeps the rest of `~/.t3`, such as your threads, settings and paired devices).    |

## Threads, projects, and workflows

| Command       | Description                                                                                                                                                                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `t3 thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `settle`, `unsettle`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `t3 project`  | Manage projects on the host (e.g. `t3 project add <path> --track <folder>`).                                                                                                                                                                     |
| `t3 workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                                           |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                                                            |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 environment` | Name this environment on every device (`t3 environment name "Big Box"`, `--reset`), or show and forget environments [linked earlier](./remote-access.md#link-another-environment) (`list`, `unlink <environment-id>`). |
| `t3 auth`        | Manage pairing codes and sessions (`pairing create`, `session list/revoke/issue`). On Linux, create pairing links with `t3 pair` instead.                                                                              |
| `t3 theme`       | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                                                    |
| `t3 policy`      | Validate, inspect, sign, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`, `sign`).                                                                |

## Diagnostics and maintenance

| Command             | Description                                                                                                |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| `t3 doctor`         | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `f10 browser setup` | Check a Linux host for the headless preview browser, and print the one-time setup commands it needs.       |
| `t3 browser open`   | Open a URL in this host's default browser.                                                                 |
| `t3 trace summary`  | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `t3 feedback`       | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
