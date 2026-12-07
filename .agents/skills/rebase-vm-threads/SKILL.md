---
name: rebase-vm-threads
description: Back up the fork's vm-threads branch to a dated fork branch, rebase it onto upstream's latest release, then re-prove VM isolation (independent subagent review plus vm:prove) before force-pushing.
disable-model-invocation: true
---

# Rebase vm-threads

`vm-threads` is a fork-only branch that adds VM-isolated threads to upstream T3 Code; `docs/internals/18_vm-threads.md` is its maintainer summary. A **hole** is any way a VM thread's agent can reach the host, the user's credentials, other threads or projects, or the network beyond the routes the server builds for it.

Upstream **drift** is the main risk. Upstream doesn't know VM threads exist, so every new feature that reads a thread's folder, starts a process, or adds an MCP tool is a hole until the branch closes it, and a clean merge says nothing about that. The rebase is done when the branch sits on upstream's latest release, checks are green, an independent reviewer finds no hole, and `vm:prove` passes.

## 1. Back up, then pin the refs

Fetch upstream `main` with `--tags` (the remote pointing at `pingdotgg/t3code`) and the fork's `vm-threads` (the remote `vm-threads` tracks).

The target is upstream's latest release, not `main`'s tip: a release is a tag on `main` named `vX.Y.Z` with no suffix (`-nightly`, `-preview` and `-alpha` tags are not releases).

```sh
release=$(git tag --list 'v[0-9]*' --sort=-v:refname | grep -Exm1 'v[0-9]+(\.[0-9]+)*')
```

If `git merge-base --is-ancestor "$release" vm-threads` succeeds, the branch already contains that release: stop and tell the user there is nothing to rebase onto yet.

Then back up the local `vm-threads` tip to a fork branch named for today's date and the upstream version the branch sits on:

```sh
version=$(git describe --tags --abbrev=0 --match 'v[0-9]*' "$(git merge-base vm-threads <upstream>/main)")
backup="vm-threads-backup/$(date +%F)-$version"
git branch "$backup" vm-threads
git push <fork remote> "$backup"
```

Push it plainly, without force. If the name already holds a different commit, locally or on the fork, add `-2` and retry.

Then local `vm-threads` must equal the fork's copy; if they differ, stop and ask the user. Record:

- `OLD_BASE`: `git merge-base vm-threads <upstream>/main`
- `NEW_BASE`: `$release`, by name and by commit (`git rev-parse "$release^{commit}"`)
- `FORK_TIP`: the fork's `vm-threads` commit, for the push lease
- `BACKUP`: the backup branch, the rollback

Done when `git ls-remote <fork remote> "refs/heads/$backup"` shows the `vm-threads` tip, all four are recorded, and you know how far upstream moved (`git log --oneline OLD_BASE..NEW_BASE | wc -l`).

## 2. Rebase in a worktree

Create `git worktree add ../t3code-vm-rebase -b vm-threads-rebase vm-threads` next to the user's checkout, so their checkout and anything running from it keep the old branch. Run `vp i` there.

Register the translation catalog merge driver. It merges catalogs by key, so they stop the rebase only when both sides changed one key differently. Copy it out of the tree, because the branch's early commits predate it:

```sh
common=$(git rev-parse --path-format=absolute --git-common-dir)
cp .agents/skills/rebase-vm-threads/merge-catalog.mjs "$common/vm-merge-catalog.mjs"
git config merge.vm-catalog.driver "node $common/vm-merge-catalog.mjs %O %A %B %P"
mkdir -p "$common/info"
grep -qxF 'apps/*/src/i18n/translations/*.json merge=vm-catalog' "$common/info/attributes" 2>/dev/null ||
  echo 'apps/*/src/i18n/translations/*.json merge=vm-catalog' >> "$common/info/attributes"
```

Fold the branch into one commit per area with `bash .agents/skills/rebase-vm-threads/reshape.sh OLD_BASE`. It keeps the tree and lists each folded commit's subject in its area's message, so the rebase stops at most once per area for an upstream hunk, however many commits since the last rebase touched it. It refuses a changed path that no area claims; add that path to an area in the script. Record `RESHAPED` (the new `HEAD`), then run `git -c rerere.enabled=true rebase NEW_BASE`.

Resolve each conflict by keeping upstream's change and re-applying the VM behaviour on top of it. VM checks, `isolation` fields, fail-closed branches and their tests always survive the resolution. When upstream restructured the code, re-implement the VM change on the new structure (read the original commit with `git show`) instead of forcing the old text in. When the commit only wrapped or re-indented upstream code, `git diff -w <commit>~ <commit>` shows its real change: take upstream's side (`git show :2:<path>`) and re-apply that. Prefer re-applying beside upstream's lines (an early return, a separate case, a new file) over editing inside them, so the next rebase conflicts less.

VM tests live in fork-owned files beside the upstream test file, so a resolution cannot drop them. A new VM test goes there too:

- `Foo.vm.test.ts` when the tests need only small helpers; copy those in.
- `Foo.vm.testkit.ts` when they need `Foo.test.ts`'s harness. `Foo.test.ts` exports those helpers and imports the testkit in one line, so the tests run through that import. Keep that line and the exports when resolving `Foo.test.ts`; knip flags a testkit whose import went missing. The testkit loads before `Foo.test.ts` defines its constants, so read one at the testkit's top level lazily (`Layer.suspend(() => layerTest)`).
- `Foo.vm.browser.testkit.tsx` for a browser test: it exports a function that registers the tests, and `Foo.browser.test.tsx` calls it last. The import-line form hangs the browser runner under `vi.mock`.

Take helpers from a testkit or a non-test module only: importing a `.test.ts` file registers all its tests a second time.

Some files have their own resolution:

- `pnpm-lock.yaml`: take upstream's, then `vp i`.
- `apps/server/src/provider/agentContextBudget.json`: set it to the values its test reports as measured.
- Translation catalogs (`apps/*/src/i18n/translations/*.json`) the driver left conflicted: keys are hashes of the English text and the translations are hand-written, so keep both sides' entries.

After the rebase, run `vp run i18n:generate` in `apps/web` and `apps/mobile`, then `vp run i18n:check`, and re-translate any VM string that fell back to English. Then `vp fmt apps/*/src/i18n/translations` and fold any change into the i18n commit, since regenerated or driver-merged catalogs can fail the format check.

Then list what the resolutions lost: `node .agents/skills/rebase-vm-threads/missing-lines.mjs OLD_BASE RESHAPED`. It prints each line the branch added that no longer appears in its file at `HEAD`. Most hits are lines you deliberately re-implemented on upstream's new structure. The rest are losses, typically a VM case that lived inside an upstream test upstream deleted or rewrote; restore those, beside upstream's code rather than inside it.

If `pnpm-lock.yaml` changed (`git diff --quiet BACKUP HEAD -- pnpm-lock.yaml` fails), run `nix/update-pnpm-hash.sh` (several minutes) and fold the new hash into the commit that adds `flake.nix`: `git commit --fixup=<that commit> nix/unwrapped.nix`, then autosquash as in step 4.

Done when the rebase has finished, `git range-diff --creation-factor=100 OLD_BASE..RESHAPED NEW_BASE..HEAD` pairs every area commit, none dropped or emptied without a reason you can state, and you can state a reason for every line `missing-lines.mjs` still prints.

## 3. Checks

Run `vp i`, then `vp run check:changed NEW_BASE` (it covers the whole branch), then `vp run vm:image` and `vp test run packages/vm-firecracker` on this KVM host so the VM-booting tests run too; they fail without the guest agent the image step builds.

A typecheck can fail in `check:changed` without its error standing out: it hides among about a thousand `TS377141` suggestions and reads `file(line,col): error`. `vp run --last-details` names the failing package; run `vp exec effect-tsgo tsrs --noEmit` there and grep for `): error`.

Web browser tests run from `apps/web` with `vp test run --project browser <file>`; without `--project` they hang. Ones that cannot launch a browser show up only as an unhandled error, not as failed tests. After an upstream Playwright bump, install its browser as CI does: `node apps/web/node_modules/playwright/cli.js install --only-shell chromium`.

Then build the flake the user's home-manager installs: `nix build .#default --no-link -L` (several minutes). Nothing else exercises it, and its `--replace-fail` patches and `pnpmDeps` hash break silently when upstream changes the text they target or the lockfile. Fix a patch whose target upstream rewrote, or drop it when upstream now does the same thing, and fold the change into the commit that adds `flake.nix` as in step 2.

Done when every test file in each total ran and passed, or each failure also fails on `NEW_BASE` alone (show it), and the nix build succeeds on the tip you will push.

## 4. Isolation review

Start a fresh general-purpose subagent once step 2 is done, alongside step 3, so its read isn't anchored on your conflict resolutions. Brief it with pointers only: read `.agents/skills/rebase-vm-threads/isolation-review.md`, then review the worktree with `OLD_BASE`, `NEW_BASE`, `RESHAPED` and `HEAD` filled in, writing its findings to a file outside the repo whose path you give it.

Fix every finding with a test that fails before the fix. A fix for VM behaviour a resolution lost belongs in that commit: `git commit --fixup=<commit>`, then `GIT_SEQUENCE_EDITOR=true git rebase -i --autosquash NEW_BASE`. A hole the branch already had gets a commit of its own. For a finding you judge false, or real but not a hole (nothing reaches the guest and the agent can't use it), write down why. Then send the same reviewer your fixes and reasons and have it recheck each finding.

Done when the reviewer agrees every finding is fixed, false, or not a hole.

## 5. Prove

Run `vp run vm:image` (it rebuilds only what changed, such as a new Claude CLI version from an SDK bump), then `vp run vm:prove --claude-instance <id>` with a signed-in Claude instance. Ask the user which instance if the default `claudeAgent` isn't signed in.

Done when `vm:prove` exits 0 on the tip you will push, after every fix.

## 6. Land

Show the user a summary: the release the branch now sits on, how far upstream moved, each conflict and how you resolved it, the review's findings and fixes, the nix build, and the `vm:prove` result. Rewriting the fork needs the user's yes. Then:

1. Move `vm-threads` to the rebased tip. If a checkout has `vm-threads` checked out, confirm it is clean and run `git reset --keep vm-threads-rebase` there; otherwise `git branch -f vm-threads vm-threads-rebase`. Tell the user to restart anything running from that checkout.
2. `git push --force-with-lease=vm-threads:FORK_TIP <fork remote> vm-threads`.
3. Remove the worktree and the `vm-threads-rebase` branch. Keep `BACKUP`, locally and on the fork, until the user drops it.
