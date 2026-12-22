---
name: test-t3-app
description: Test T3 Code's web and desktop UI through its built-in Browser panel against isolated development state. Use for browser verification, browser pairing recovery, and test fixtures. Use test-t3-mobile for native mobile verification.
---

# Test T3 web and desktop

Use T3's built-in Browser panel for verification. Follow the recovery steps
below before declaring it unavailable. Do not install or switch to another
automation system. For native mobile testing, use
[test-t3-mobile](../test-t3-mobile/SKILL.md).

## Start the app

Reuse this task's healthy dev server. Otherwise run `vp run dev` from the
repository root and retain its terminal session. Use the worktree's ignored
`.t3` state and read the actual ports and pairing URL from the dev-runner output.
Never run against `~/.f10/userdata` or `~/.t3/userdata`, or set `VITE_HTTP_URL` or `VITE_WS_URL`.

Test with meaningful project and thread data. Read
[references/sqlite-fixtures.md](references/sqlite-fixtures.md) only when
inspecting or seeding SQLite. Stop the test server before direct fixture writes.

## Drive agent turns for free

Do not spend a paid model to see a turn render. `vp run dev` registers the
`Replay in VM (dev)` provider: the real Claude CLI in a VM thread, answered from
recordings. Its models are the recordings. `showcase` covers thinking, tool
calls, approvals, and markdown; `question`, `approval`, `todo-list`,
`multi-turn`, `command-output`, `bench-heavy`, and `bench-stream` (a long turn
to stop) cover one flow each.

It needs KVM and a guest image. Run `vp run vm:image --base-dir <home>` once
before the dev server starts (`<home>` is `.t3` in a worktree). Without
`/dev/kvm`, launches say so; report that rather than using a paid model.

Press `Ctrl+Alt+Shift+R` for a picker (GNOME takes that key for screen
recording), call `window.t3dev.replay("showcase")`
with `preview_evaluate` (both start supervised threads), or run
`node apps/server/src/bin.ts thread start --base-dir .t3 --provider vmReplay --model showcase --worktree main <project> "go"`.
In the composer, choose **New VM** with it. `Replay (dev)` is the older host
agent, which servers refuse while **VM threads only** is on, the default.
Stop the dev server with SIGTERM or Ctrl+C and wait for it to exit: it saves its
VMs first, and killing it leaves them running.
When the test needs real provider behavior, use that provider's cheapest
model, such as Haiku for Claude or Luna for Codex.

## Use the Browser panel

Call `preview_status`. If no tab can be automated, call `preview_open`, including
when status reports `available: false` or `tabId: null`. Status can report
unavailable simply because no tab exists yet; opening a tab needs no user action.
Stop verification and explain the blocker only if the tools are absent or
`preview_open` reports unavailable or fails.

Navigate to the complete startup pairing URL once with
`preview_navigate`, then use `preview_snapshot` and T3's interaction tools.
If the token was consumed or expired, run `node apps/server/src/bin.ts pair`
for a fresh one. Keep using the same tab.

## Pair the Browser panel over RTC

For end-to-end encrypted pairing, the dev server must run under the dev gateway.
If dev printed "No dev gateway", run `vp run gateway` and restart `vp run dev`.
Keep `.agents/skills/test-t3-app/scripts/rtc-up.sh <home> <vite-origin>` running as a
retained background task. It starts podman ntfy and a local STUN server and
configures the gateway. Stopping the task stops both.
Then mint a link with `node apps/server/src/bin.ts pair --rtc --base-dir <home> --ttl 30m`.
A page that its own environment serves refuses to save another environment
until the tab is signed in. Navigate to a direct pairing URL first, then to the
RTC `/pair#…` link, and press Pair. `f10-gateway devices --state <state>` lists
the paired tab, where `<state>` is what
`node apps/server/scripts/dev-gateway-state.ts <home>` prints (it refuses the
installed F10's gateway).

## Verify and retain

Exercise the affected flow and capture the state that proves it works. Actually
look at the rendered result and think as a user using the feature—check layout,
visual hierarchy, alignment, and end-to-end flow—and iterate on anything that
feels awkward or unfinished until you are satisfied before handing back. Keep
the server, state, and panel available while the user inspects or iterates.
An assistant turn ending is not teardown. Stop only processes you started,
using retained terminal sessions or captured PIDs.

When sharing is requested, start with `vp run dev --share` and give the user
a fresh complete pairing URL that you have not consumed. Keep other credentials
out of screenshots, commits, and replies.
