# Resolving conflicts

In a rebase, `ours` and `HEAD` are upstream's side; `theirs` is the fork's commit.

## The rule

Keep upstream's change and re-apply the fork's behaviour on top of it. The fork's checks always survive: `isolation` fields, gateway and direct-access branches, scopes, allowlists, everything that fails closed, and their tests. When upstream restructured the code, re-implement the change on the new structure (`git show $FORK_TIP:<path>`, `git log $OLD_BASE..$FORK_TIP -- <path>`) instead of forcing the old text in. Where the fork only wrapped or re-indented upstream's code, `git diff -w $OLD_BASE $RESHAPED -- <path>` shows its real change.

## Keep the next rebase small

Every line of difference from upstream is a future conflict. While resolving, and in any fork change:

- Add beside upstream's lines (an early return, a separate case, one last pipe step, a new file), not inside them. Don't re-indent upstream's code to wrap it.
- Leave upstream's comments alone, also where they mention T3 Connect. Change one only together with the code it describes.
- Put new helpers in a fork file, or at the end of the file, not between upstream's functions.
- Put a fork import on a line of its own, away from the lines upstream keeps editing (the `gt-*` imports).
- Keep upstream's name and path for anything of upstream's that the fork keeps.
- Leave a harmless unused thing (a catalog version, an icon, an allowlist entry) where deleting it would only make a difference.

## Deleted files

`settle-deletions.sh` does the mechanical part and prints three kinds of line.

- `deleted`: the fork removed the file, or the whole folder upstream added it to. It stays removed. **Port check:** before step 4, read upstream's change to each deleted file whose job another fork file now does (`git diff $OLD_BASE $NEW_BASE -- <path>`), since nothing else will show it to you. Known pairs: `packages/ssh/src/tunnel.ts` and `remoteNodeEnv.ts`, `pairing.ts`, `command.ts`; mobile's `Welcome*` and `SettingsNotifications*` screens and what replaced them.
- `PORT`: **upstream** removed a file the fork edited, usually by moving its contents. Find where they went (`git show --stat <the commit it names>`), port the fork's lines there or into a fork-owned test, then `git rm` the old file. `git add` would silently keep a dead copy.
- `DECIDE`: the fork deleted it, but this isn't the deleting commit, so git may have missed a rename. Look for the fork's copy under another name before you remove it.

A feature the fork removed stays removed, including what upstream adds to it: T3 Connect (Clerk, the relay, managed tunnels, `infra/relay` and `infra/state-key`), the hosted app as a client, QR and store links to upstream's phone app, the AppImage and the desktop `.deb`, the SSH tunnel and remote launcher, mobile push and Live Activities, and the "Use in another app" MCP dialog.

## Files with their own answer

- `pnpm-lock.yaml`: `git.sh` keeps upstream's. Run `vp i` after the last stop; see below.
- Translation catalogs (`apps/*/src/i18n/translations/*.json`): keys are hashes of the English text and the translations are hand-written. The driver merges by key and stops only where both sides changed one key differently: keep every key of both sides, and for a shared one the fork's text if only the fork's wording fits the fork.
- `apps/server/src/provider/agentContextBudget.json`: set it to the values its test reports as measured.
- `DesktopInstance.ts` is the fork's rewrite of upstream's `DesktopClerk.ts`, and git merges them as one renamed file. Keep the fork's, then read upstream's change to `DesktopClerk.ts` for features to port.
- `release-desktop.yml` is upstream's and `f10-release.yml` calls it: after resolving, compare the inputs one passes with the ones the other declares.

## Mass rewrites

In v0.1.18 upstream replaced barrel imports with per-module ones across the repo. Applying the same rewrite to both of the fork's sides first cut the conflicts from 905 to 621:

1. Write a script that makes upstream's change to a checked-out tree. Build any name map from the refs, never from the checkout, so every tree is rewritten alike. Leave alone, and print, what it can't map.
2. Run it on `$OLD_BASE` and commit that as `MOD_BASE`. Run it on each commit of the reshaped branch, on top of `MOD_BASE`, so the areas stay separate; the tip is `MOD_RESHAPED`. Add both to `$tools/refs` and tag them, or git may collect them.
3. `bash "$tools/git.sh" rebase --onto "$NEW_BASE" "$MOD_BASE"`.
4. Where a later step names `OLD_BASE` and `RESHAPED` for a script (`settle-deletions.sh`, `connect-leftovers.mjs`, `missing-lines.mjs`, `range-diffs.sh`), pass `MOD_BASE` and `MOD_RESHAPED`. `stop.sh` does so itself.

## Imports

`resolve-imports.mjs` merges a hunk's imports name by name and leaves it alone when a side holds anything else, when both sides changed one name, or when a name would be imported twice. It works on markers with a base (`diff3`); it says how to rebuild a file whose markers have none. Try `--dry-run` first if you have already edited the file.

## Fork tests

They live in fork-owned files beside upstream's test file, so a resolution can't drop them. `vm` stands for VM threads, `rtc` for the gateway and WebRTC:

- `Foo.vm.test.ts` or `Foo.rtc.test.ts` when the tests need only small helpers; copy those in.
- `Foo.vm.testkit.ts` when they need `Foo.test.ts`'s harness. The hook in `Foo.test.ts` is one block at the **very end** of the file, where it doesn't conflict: `import "./Foo.vm.testkit.ts";` and `export { helperA, type HelperB };`. Upstream's helpers get no inline `export`. Keep the block when resolving; knip flags a testkit whose import went missing. The import still runs first, before `Foo.test.ts` defines its constants, so read those lazily in the testkit (`Layer.suspend(() => layerTest)`).
- `Foo.vm.browser.testkit.tsx` for a browser test: it exports a function that registers the tests, and `Foo.browser.test.tsx` calls it last. The import form hangs the browser runner under `vi.mock`.

Take helpers from a testkit or a non-test module only: importing a `.test.ts` file registers its tests a second time. When upstream renames `Foo`, rename the fork's files to match.

## Renames that aren't only names

When upstream replaces a helper, read what the new one needs before swapping it into fork code. In v0.1.17 `mFallback` became `mSource`, which throws until GT is initialized: right in the clients, a crash on the server, where the fork builds its Git refusals. It typechecked.

## After the last stop

1. In `pnpm-workspace.yaml`, drop every `patchedDependencies` entry whose patch file the fork deleted, or `vp i` fails with `ERR_PNPM_UNUSED_PATCH`. Check that the `package.json` files dropped the Clerk packages again. Then `vp i`, and fold the lockfile into the last commit ("scripts, CI and config"). Against upstream's lockfile it should lose packages only Connect needs and gain only the fork's own.
2. `vp run i18n:generate` in `apps/web` and `apps/mobile`, then `vp run i18n:check`. Translate fork strings that fell back to English again. `vp fmt 'apps/*/src/i18n/translations'`, and fold the result into the translations commit.
3. Clear `connect-leftovers.mjs`'s MUST lists, then typecheck. Upstream's new files merge without a conflict and can import what the fork removed, and code upstream **moved** out of a file the fork edits arrives without the fork's edit: for each file where you took upstream's removal of code the fork had changed, find where the code went and re-apply the change there.
