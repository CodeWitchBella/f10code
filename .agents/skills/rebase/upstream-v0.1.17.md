# Notes for the rebase onto v0.1.17

Written 2026-12-22 from trial merges of `main` at `2355a7bc7c` (on v0.1.16) with v0.1.17. They are hints for this one rebase: check them against the tree, and delete this file when it is done.

**Size.** 2562 upstream commits. `reshape.sh` gives 11 commits and 10 stops. The first is settled by `settle-deletions.sh` alone (88 deleted files, 26 new ones in removed folders). The rest had 542 conflict hunks with `diff3` markers; `resolve-imports.mjs` settled 109.

## Renames and moves

- **Adapters lost their V2 suffix** (68e94006ff). `ClaudeAdapterV2.ts` is now `ClaudeAdapter.ts` and `ClaudeAdapterSupport.ts`; its test shows up as a `PORT` line, with 683 fork lines to move into `ClaudeAdapter.test.ts`. Rename `ClaudeAdapterV2.vm.testkit.ts` to match, and fix the imports in `ClaudeVm*.ts`.
- **Server testkits moved** from `apps/server/src/orchestration-v2/testkit/` to `apps/server/testkit/`. `Orchestrator.control-reads.vm.testkit.ts` and `ThreadHandoff.vm.testkit.ts` import the old place. Benchmarks moved from `integration/` to `benchmarks/`, and `cli/server.ts` is `serverCommand.ts`.
- **`client-runtime` state was split.** `environmentSessions.ts`, `environmentThreads.ts` and `environmentShells.ts` are new, merge cleanly, and hold code the fork edited in `session.ts`, `threads.ts` and `shell.ts`. Re-apply the fork's edits there: the DPoP signer, session state over the socket, no HTTP snapshot on an RTC route. `state/assets.ts` lost its favicon code to `projectFaviconUrls.ts`.
- `ws.ts`'s route is now `makeWsRoute(startRpcServer)`. For the route tail (from `export const makeWsRoute` or `export const layer` to the end), take v0.1.17's side and re-add the fork's three edits:
  1. In `makeWsRoute`: `directFileAttachments: isDirectRouteRequest(request) || isRtcWsRequest(request) ? …`. Without it paired devices lose the 2 GiB upload cap. Never make `isDirectRouteRequest` itself true for them.
  2. In `layer`, after `const sql = …`: `const hostCode = yield* HostCodeFolders.make;`.
  3. In `layer`'s `startRpcServer`: `connection.middleware` becomes `connection.middleware.pipe(HostCodeFolders.withProvidersManageCheck(hostCode, connection.session.scopes))`. **Forgetting this drops a security check without a type error**; `ws.test.ts`, "a gateway rpc channel runs /ws", fails without it. Port that test into v0.1.17's `ws.test.ts` with its fixtures, which upstream's file doesn't have: nothing else catches this.

  Nothing about the gateway goes in the tail: `gateway/GatewayServe.ts` sends rpc channels through `/ws`, `server.ts` starts it with `GatewayServe.overRoutes` and provides `GatewayLink.layer` to `layerRoutes`, and `authenticateWebSocketUpgrade` must keep `rtcWsSession(request)` as its first check.

- `ws.ts`'s handlers are split into groups. Lay the fork's VM file handlers over upstream's groups from a fork file instead of editing inside them.
- `server.ts` keeps the Node server handle itself now, so the fork's version of that can go.

## client-runtime's tests became stories

Upstream deleted ten `client-runtime` tests (b5c28fa507) and wrote `stories/` and `testkit/` instead.

- `PORT` lines: `authorization/layer`, `connection/driver`, `connection/registry`, `rpc/session`, `state/environmentHttpAuth` and `state/threads-atoms` hold no fork tests: `git rm`. `connection/{onboarding,resolver,supervisor}` and `state/shell-sync` do. Check that their RTC cases are in the `*.rtc.test.ts` files first; if those don't exist yet, move the cases there with a copy of their harness.
- `testkit/FakePlatform.ts` and `FakeRelay.ts` import modules the fork removed, so no story compiles until they are adapted. Take the relay parts out of the testkit and drop the stories that only test Connect.
- `serverRuntimeStartup.autoPull.test.ts`: accept upstream's deletion.

## Arrivals without a conflict

`connect-leftovers.mjs` lists these. The ones that aren't obvious:

- `apps/server/src/cloud/hasCloudPublicConfig.ts` (delete) and what calls it, `apps/server/src/preview/http.ts` (`traceLocalHandlerWork`), `apps/server/src/guest/http.test.ts`.
- `apps/mobile/src/features/layout/account-presentation{,.android}.tsx` (delete, with their route in `Stack.tsx`) and `HomeScreen.tsx`.
- The VM browser tests mock `rpc/requestLatencyState`, which is gone.
- `docs/user/home-screen-widgets.md` is new: check that it is true for the fork.

## Database

29 new migrations, 136 to 164. With `Migrations.ts` resolved, paths A and B came out equal. Upstream replaced `hasPendingMigrations` with `checkMigrations` and `checkDatabaseFile`; put both fork hooks back. Pending fork migrations must count as pending (add the check to the new functions), and `runForkMigrations` must run after a full run.

## Dependencies

Node, Effect, Expo and React Native don't change, so the rootfs `FROM` and the NDK stay. Two fork-deleted patches come back in `patchedDependencies`: `@clerk/expo-native-components` and `@alchemy.run/test`. Desktop's `electron-store` has no user left. Upstream's no-mock-soup lint is stricter, so expect it to flag fork tests.

## For the remote review

- Upstream's scope lists are unchanged.
- New RPCs to place: `homeWidgetsApplyEdits`, `homeWidgetsDelete`, `homeWidgetsSubscribe`, `issuesSummaries`, `pullRequestsArtifacts`, `secretsStorePasted`, `sourceControlPublishHost`.
- New endpoint `POST /api/preview/open`, not allowed over RTC today: decide whether a client needs it.

## Leftover from the last rebase

It registered a merge driver for all worktrees: `merge.vm-catalog.driver` in the shared config, a line in `.git/info/attributes`, and `.git/vm-merge-catalog.mjs`. `git.sh` overrides it. Nothing in the skill needs it any more, but ordinary merges of branches with translations profit from it. Ask the user whether to remove all three at landing, when no merge is running.
