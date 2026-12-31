---
name: rebase
description: Rebase F10 Code's main branch onto upstream T3 Code's latest release - back up, rebase, bump the fork's own pins, prove again that VM isolation and the remote access gateway hold, then land. Use when asked to rebase the fork, take upstream's changes or update to a new T3 Code release.
disable-model-invocation: false
---

# Rebase the fork

The fork adds VM-isolated threads (`docs/internals/18_vm-threads.md`) and replaces T3 Connect and direct access with the `f10-gateway` and encrypted WebRTC (`docs/internals/05_remote.md`). A **hole** is any way a VM thread's agent can leave its VM, or any way someone reaches the environment, or does more in it, than the gateway and its scopes allow.

Upstream **drift** is the main risk. Upstream knows about neither feature, so everything it adds is a possible hole, and a clean merge says nothing about that. The rebase is done when the branch sits on upstream's latest release, checks are green, both reviewers find no hole, and `vm:prove` and the remote proof pass.

Below, `main` is the fork's branch (local `main`, tracking `origin/main`); upstream's is `upstream/main`.

**Stop and ask the user** at these points, and only continue on a yes given in this rebase:

- Unmerged work or a moving `main` (step 1).
- Upstream switched its mobile app to Nitro (step 1).
- A CI dry run (step 7): it pushes a branch and can publish host files.
- A new fork migration (step 5), a new Rust crate or Flatpak permission (`pins.md`).
- Rewriting `main` and the force-push (step 8).

Push only to `origin`, never to `upstream`.

**Defaults the user can change** (say in the summary which ones you used):

- Crypto and transport pins move only for a security advisory (`pins.md` lists them).
- What the fork removed stays removed: T3 Connect above all, and the list in `conflicts.md`.

## 1. Check, back up, pin the refs

Check with `git remote -v` that `origin` is the fork (`CodeWitchBella/f10code`) and `upstream` is `pingdotgg/t3code`. Fetch `upstream/main` with `--tags`, and `origin/main`.

The target is upstream's latest release: a tag on `upstream/main` named `vX.Y.Z` with no suffix.

```sh
release=$(git tag --list 'v[0-9]*' --sort=-v:refname | grep -Exm1 'v[0-9]+(\.[0-9]+)*')
```

If `git merge-base --is-ancestor "$release" main` succeeds, stop: there is nothing to rebase onto yet. If local `main` and `origin/main` differ, stop and ask.

**Work in flight.** A branch cut from the old `main` brings every old commit back when it is merged later. List what is unmerged:

```sh
git for-each-ref --no-merged=main --sort=-committerdate --format='%(committerdate:relative)%09%(refname:short)' refs/heads refs/remotes/origin
```

Show the user the branches that look alive (backups aside) and ask for each: merge it first, drop it, or carry it over in step 8. Ask that no thread lands on `main` until step 8 is done. Merge the ones they want merged before you go on.

Then back up `main`, and keep the refs and a copy of this skill's scripts outside the checkout. Mid-rebase the checkout holds other versions of them:

```sh
tools=$(git rev-parse --path-format=absolute --git-common-dir)/f10-rebase
mkdir "$tools" || exit   # it exists: a rebase is unfinished, so read its refs file and ask
cp .agents/skills/rebase/* "$tools/"
OLD_BASE=$(git merge-base main upstream/main)
NEW_BASE=$(git rev-parse "$release^{commit}")
FORK_TIP=$(git rev-parse main)
BACKUP="backup/$(date +%F)-$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$OLD_BASE")"
git branch "$BACKUP" main
git push origin "$BACKUP"
printf '%s=%q\n' tools "$tools" OLD_BASE "$OLD_BASE" NEW_BASE "$NEW_BASE" FORK_TIP "$FORK_TIP" BACKUP "$BACKUP" > "$tools/refs"
```

Push the backup plainly, without force. If the name is taken by a different commit, add `-2`.

Every later command that names `$tools` or a ref starts with this line, because your shell forgets variables between calls:

```sh
. "$(git rev-parse --path-format=absolute --git-common-dir)/f10-rebase/refs"
```

**Has upstream switched its mobile app?** Upstream plans to replace `apps/mobile` (React Native) with `apps/mobile-nitro`; on 2026-12-29 it still shipped the former. Check the target:

```sh
git grep -niE 'nitro.*(supersede|future|trial)|shipping today' "$NEW_BASE" -- AGENTS.md apps/mobile-nitro/README.md
git grep -nE 'applicationId =|PRODUCT_BUNDLE_IDENTIFIER =' "$NEW_BASE" -- apps/mobile-nitro
git grep -l 'mobile-nitro' "$NEW_BASE" -- .github/workflows   # read any that releases to a store
```

It has switched when store releases build `apps/mobile-nitro`, it takes the shipping id `com.t3tools.t3code`, or `apps/mobile` is gone. Then stop and ask before you rebase: F10's Android release (APK signing, OTA, Google Play, the `f10-rtc` module) is built on `apps/mobile` and needs a migration plan. Say in step 8's summary what you found either way.

Done when `git ls-remote origin "refs/heads/$BACKUP"` shows the `main` tip, `cat "$tools/refs"` shows every ref, the user has answered for each live branch, you know which mobile app upstream ships, and you know how far upstream moved (`git rev-list --count $OLD_BASE..$NEW_BASE`).

## 2. Rebase in a worktree

`git worktree add ../f10code-rebase -b main-rebase main`, next to the user's checkout, so it and anything running from it stay on the old branch. Run `vp i` there, then:

```sh
bash "$tools/reshape.sh" "$OLD_BASE"
echo "RESHAPED=$(git rev-parse HEAD)" >> "$tools/refs"
bash "$tools/git.sh" rebase "$NEW_BASE"
```

`reshape.sh` folds the branch into one commit per area and keeps the tree: first the deletions, then the files only the fork has, then edits to upstream's files by folder. Each commit's message names the old tip, its upstream base and the area's previous fold, which is how the original commits are found later. No file is in two commits, so nothing conflicts twice. `git.sh` is git with this rebase's settings (catalog and lockfile merge drivers, `diff3` markers, `rerere`). It sets them for that one command and writes nothing to the shared config, which other worktrees use. Run **every** `rebase`, `rebase --continue` and `rebase --abort` through it.

**Mass rewrites first.** Before the rebase, look for one mechanical change upstream made to hundreds of files (`git diff --stat $OLD_BASE $NEW_BASE`), such as a new import form. If there is one, apply it to both the old base and the reshaped branch, as "Mass rewrites" in `conflicts.md` says: every file the fork touched conflicts otherwise.

Read `conflicts.md` now. Then, at each stop (`stop.sh` runs 1 and 2, `next.sh` runs 4 and then the next stop's 1 and 2):

1. `bash "$tools/settle-deletions.sh" "$OLD_BASE" "$NEW_BASE" "$RESHAPED"`. It settles the whole first stop, and at later ones lists the files whose edits need porting. Save its first output for the port check in `conflicts.md`.
2. `node "$tools/resolve-imports.mjs"`. It settles the hunks that are only imports. Read its output: a name "still named in the file" after the last hunk is resolved needs its import back, or its use is stale.
3. Resolve the rest by hand, following `conflicts.md`. `hunks.mjs <files>` prints each hunk as two small diffs, `pick.mjs` takes a side per hunk, and `merge-package.mjs` merges `package.json` files by key.
4. `git add` the files, check `git diff --cached | grep -nE '^\+(<<<<<<<|\|{7}|>>>>>>>)'` finds nothing, `git commit --no-verify -C REBASE_HEAD` (the pre-commit formatter fails on a half-rebased tree), and `GIT_EDITOR=true bash "$tools/git.sh" rebase --continue`. A fix for another area's commit becomes a `--fixup` for the autosquash in step 6.

After the last stop, follow "After the last stop" in `conflicts.md`.

Done when all of these hold:

- `node "$tools/connect-leftovers.mjs" "$OLD_BASE" "$RESHAPED"`: its MUST lists are empty or you can say why each entry stays, and you have read its READ lists.
- `node "$tools/missing-lines.mjs" "$OLD_BASE" "$RESHAPED"`: you can say why each line it prints is gone. Most were re-implemented on upstream's new structure; restore the rest.
- `bash "$tools/range-diffs.sh" "$OLD_BASE" "$RESHAPED" "$NEW_BASE" <scratch folder>`: every commit has its counterpart, "files only the fork has" is `=` or differs only where you adapted it, and you have read every other file except the deletions and the translations.

## 3. Bump the fork's pins

The rebase brings upstream's bumps; the fork's own pins move only here. Find them from the diff, not from memory: in `git diff $NEW_BASE HEAD`, look for versions, hashes, `@sha256:` digests and action SHAs in lines the fork added. `pins.md` says how to bump each one, which ones stay, and what to derive again afterwards. One commit per pin (`chore(vm): Firecracker v1.19.0`), so a bad bump can be dropped alone.

Done when each pin is on its newest release or has a stated reason to stay, `node scripts/f10-mirror.ts --dry-run` passes, and everything `scripts/lib/vm-host-files.ts` lists for this architecture builds, flake checks and RustSec audit included. `f10-vm-host.ts merge` needs files only an arm64 host builds.

## 4. Checks

`vp i`, then:

| What                                                          | Command                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Lint, types, knip, catalogs, tests beside changed files       | `vp run check:changed $NEW_BASE`                                                                                                                                                                                                                                                                                                                                                        |
| VM packages, booting real VMs                                 | `vp run vm:image --base-dir <home>`, then `T3_VM_TEST_IMAGES=<home>/vm/images TMPDIR=<same filesystem> vp test run packages/vm-firecracker`. The boot tests **skip silently** without an image: read the skipped count                                                                                                                                                                  |
| Guest agent                                                   | `cargo fmt --check` and `cargo test --locked`, each with `--manifest-path native/vm-agent/Cargo.toml`                                                                                                                                                                                                                                                                                   |
| Gateway, RTC library, their guards, notices and RustSec audit | Step 3's build (it counts if `nix/` and `third-party-licenses*` haven't changed since; about 25 min cold)                                                                                                                                                                                                                                                                               |
| Scope parity, crypto vectors, remote access                   | `vp test run packages/contracts/src/scopes.parity.test.ts packages/shared/src/rtc packages/client-runtime/src/rtc apps/server/src/rtc apps/server/src/gateway apps/desktop/src/gateway packages/ssh packages/host-files`                                                                                                                                                                |
| What upstream's ACP code asks of the host for a generic agent | `vp test run apps/server/src/orchestration-v2/Adapters/AcpVm.test.ts`. It sees programs, files and variables only through Effect's services, runs no code for named agents (Kimi, Devin), and otherwise only lists which ACP files import a Node module for them. A failure is a new host use: close it in `AcpVm.ts` or `AcpVmWire.ts`; add to its list only what no VM thread reaches |
| Mobile's native library is the one `nix/` builds              | `vp run mobile:rtc-native`, if `nix/` changed                                                                                                                                                                                                                                                                                                                                           |
| The feeds F10 publishes still price like the server           | `node apps/server/scripts/f10-feeds.ts <scratch folder>`; it fails when upstream's pricing reads a field the script drops                                                                                                                                                                                                                                                               |
| Android                                                       | `vp run mobile:install android` on an emulator (`test-t3-mobile`), if mobile's native dependencies or modules changed                                                                                                                                                                                                                                                                   |

iOS can't be built on a Linux host, and the Flatpak and `.deb` are built only in step 7's dry run: say in the summary what stayed untested.

Reading the results:

- Tests need the repo's Node (`engines.node`) first on `PATH`; an older one fails server tests that are fine.
- Don't run browser tests beside an Android build (they time out), or two builds of one Vite project at once (the second is refused).
- After a rebase `check:changed` tests hundreds of files: pass `--timeout 3000`, and run it when little else runs. Browser tests that fail only under load pass alone.
- `vp run mobile:install android` needs `JAVA_HOME` at a JDK 17 (Gradle keeps one in `~/.gradle/jdks`), and `--app nitro` needs `bun` on `PATH`.
- `check:changed`'s unused-patches step fails with `ERR_PNPM_PEER_DEP_ISSUES` on the fork's `main` too.
- A typecheck error hides among about a thousand `TS377141` suggestions and reads `file(line,col): error`. `vp run --last-details` names the failing package; run `vp exec effect-tsgo tsrs --noEmit` there and grep for `): error`.
- Web browser tests run from `apps/web` with `vp test run --project browser <file>`; without `--project` they hang. One that can't launch its browser shows only as an unhandled error. After a Playwright bump: `node apps/web/node_modules/playwright/cli.js install --only-shell chromium`.
- Fix a fork test that upstream's lint now flags; don't add it to an allowlist.

Done when every test file in each total ran and passed, or each failure also fails on `NEW_BASE` or `FORK_TIP` alone (show it).

## 5. Database migrations

Fork users and fresh installs reach the new schema along different paths. **A**: the old fork's database (upstream's old migrations, then fork migrations) upgraded by the new build, so upstream's new migrations run on a database that already holds `f10_` tables and rows. **B**: upstream's migrations old then new, then fork migrations. Both must end in the same database:

```sh
node "$tools/migration-paths.mjs" "$FORK_TIP" HEAD
```

It builds both paths from each ref's own server and packages, seeds `migration-seed.sql` (fork rows and the upstream rows they reference), diffs schema and rows, and exits 1 on a difference or a failed seed. When it says an `f10_` table has no seed row, add one (in `.agents/skills/rebase/` and `$tools`) and rerun.

It doesn't test that a pending **fork** migration alone makes the server upgrade the database: check that `Migrations.ts` still counts those as pending and that `Sqlite.test.ts` covers it.

Read every new upstream migration it lists, with special care for:

- Lines it marks `CARE`: a migration that rebuilds, renames or drops a table `f10_` rows reference. A copy-and-drop rebuild fires `ON DELETE CASCADE` and deletes fork rows on path A only.
- Any upstream migration that names an `f10_` object.
- An upstream id whose name differs from one already recorded: upstream's `assertV2MigrationsCanRun` refuses that database.
- A fork migration that reads or references an upstream table the new migrations change.

When the paths differ, stop. The fix is a new fork migration that carries fork data across upstream's change; a shipped fork migration stays as it is. Show the user the difference and the planned migration, and get their yes before writing it.

Done when the script prints `Paths A and B produce the same schema and rows.` on the tip you will push, and you can say why each listed new upstream migration is safe for fork data.

## 6. Two reviews

Once steps 2 and 3 are done, start two fresh general-purpose subagents beside step 4, so their read isn't anchored on your resolutions or on each other. One gets `isolation-review.md`, the other `remote-review.md`. Brief each with pointers only: its file, the worktree, `OLD_BASE`, `NEW_BASE`, `RESHAPED` and `HEAD`, the folder with step 2's range-diffs, and a path outside the repo for its findings.

Fix every finding, with a test that fails before the fix where the test clears the keep bar. A fix for fork behaviour a resolution lost belongs in that commit: `git commit --fixup=<commit>`, then `GIT_SEQUENCE_EDITOR=true bash "$tools/git.sh" rebase -i --autosquash "$NEW_BASE"`. A hole the branch already had gets its own commit. For a finding you judge false, or real but not a hole, write down why. Then send the same reviewer your fixes and reasons and have it recheck each one.

Done when both reviewers agree every finding is fixed, false, or not a hole.

## 7. Prove

**VMs.** `vp run vm:image` (rebuilds only what changed), then `vp run vm:prove --claude-instance <id>` with a signed-in Claude instance. It copies the login from `~/.f10`; when the installed F10 is the Flatpak, add `--f10-home ~/.var/app/app.f10code.F10Code/data/f10`; when the image is in a scratch home, add `--images <home>/vm/images`. Ask the user which instance if the default `claudeAgent` isn't signed in. Do this right after step 3, before the reviews: it alone shows whether a new Firecracker or kernel boots. `vp run vm:prove:acp` needs no login; run it when upstream's `packages/provider-acp*` or `effect-acp` changed.

**CI dry run**, with the user's yes. It is the only build of the Flatpak and the fenced server archive before users get them; the `.deb` is built only by a run that publishes. It pushes a branch to `origin`. The `f10-release` environment takes runs from `main` only, so a branch can't publish host files, and a bundle needs published ones: if `nix/` changed, push a throwaway commit on top that takes `nix/`, `third-party-licenses/gateway` and `apps/mobile/modules/f10-rtc/{prebuilt.json,NOTICES.txt}` from `$FORK_TIP`; the Android build fails if one is missing. The new host files then get their first packaged build in the nightly after landing.

```sh
branch=rebase-dry-run-$(date +%F)
git push origin "main-rebase:refs/heads/$branch"
gh workflow run f10-release.yml -R CodeWitchBella/f10code --ref "$branch" -f publish=false
```

Without a yes, say in the summary that the packaged builds are untested. Delete the branch when the run is done.

**Remote access.** The attack suites are in [`tests/rtc-attacks`](../../../tests/rtc-attacks/README.md); the README has the setup. Run its `run.sh`:

1. `smoke`, `refusal`, `http`, `signaling` on a dev gateway.
2. `fence` and `TARGET=packaged ... http` with `SERVER_ARCHIVE` pointing at the dry run's server archive. Without a dry run, use a published nightly's archive with its `f10-gateway` replaced by a release build of this tree's (`nix build ./nix#f10-gateway`, whose result is the file itself, not a folder); that tests the fence but not this tree's server.
3. `browser` with a hosted web build.
4. `CONTROL=1` on `http` and `fence`: every row that has a control must say FAIL. `http` has 7, `fence` has 22; the others of `http` still say PASS.
5. `stun` too if STUN or SDP code or str0m changed. `mutation check`, and the mutation run itself only if the gateway's or a client's protections changed.

Then one pass as a user: the web app over RTC (`test-t3-app`), and Android if mobile changed.

**Block the hosted names.** The gateway's defaults are the team's real `ntfy.f10code.app` and `stun.f10code.app`. The suites' `run.sh` blocks them. Run your own servers that could turn remote access on through `tests/rtc-attacks/common/block-names.sh` with a scratch `HOME`. It exits 97 without running the command if the names aren't blocked. If you can't block them, skip that run and say so.

An upstream rename can break the suites, since they import this tree's modules by path: fix the suites and leave the product alone.

Done when `vm:prove` exits 0 and every harness row passes on the tip you will push, after every fix.

## 8. Land

Show the user a summary: the release the branch now sits on and how far upstream moved; each conflict that needed judgement and how you resolved it; each pin bumped or held back; the new upstream migrations and the `migration-paths.mjs` result; both reviews' findings and fixes; the proof results; what stayed untested; and the branches to carry over. Get their yes, to the cache upload too if `nix/` changed, then, in this order:

1. Fetch. `origin/main` must still be `FORK_TIP`; if not, stop and ask.
2. If `nix/` changed, prime CI's Nix cache from this desktop: `scripts/f10-nix-cache-push.sh build` in the rebase worktree, at the tip you will push. Step 3 already built nearly all of it here, so this mostly uploads, and CI then downloads the kernel, Firecracker and gateways instead of building them, with the first nightly waiting on it. It opens a browser for a Cloudflare sign-in only the user can do, so tell them before you start it. It needs their key at `~/.config/f10/nix-cache-local.sec`. It can't prime the arm64 VM files, which CI still builds on its arm64 runner. If it fails or the user would rather not sign in, go on: CI builds everything itself, only slower.
3. Move `main` to the rebased tip. If a checkout has `main` checked out, confirm it is clean and run `git reset --keep main-rebase` there; otherwise `git branch -f main main-rebase`. Tell the user to restart anything running from that checkout.
4. `git push --force-with-lease=main:$FORK_TIP origin main`. The nightly release builds whatever `main` holds at 03:00 UTC.
5. Carry over the branches the user chose, each in its own worktree: it must already contain `FORK_TIP` (merge the old `main` into it before step 4 if not), then `git rebase --onto main $FORK_TIP <branch>`. This flattens merge commits. A branch that isn't carried over must not be merged later; tell the threads that own them.
6. If `nix/` changed, wait for the **F10 host files** workflow, then rerun `vp run mobile:rtc-native --pin`, which must change nothing. Watch the first nightly. Workflows that are new in upstream are enabled on the fork by default: with the user's yes, turn off each one the fork doesn't need (`gh workflow disable <file> -R CodeWitchBella/f10code`).
7. Remove the worktree, the `main-rebase` branch, the dry-run branch and `$tools`. Keep `BACKUP` and every older `backup/` branch, locally and on the fork: the reshaped commits point into them, and they are the only copy of the original commits. If the user wants to drop one, say so first.
8. Update this skill with what this rebase taught: rules in `conflicts.md`, and delete the notes on the release you just passed.
