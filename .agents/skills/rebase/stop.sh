#!/usr/bin/env bash
# At a rebase stop: settle deletions, merge imports, then list the files left with their hunk counts.
. "$(git rev-parse --path-format=absolute --git-common-dir)/f10-rebase/refs"
bash "$tools/settle-deletions.sh" "${MOD_BASE:-$OLD_BASE}" "$NEW_BASE" "${MOD_RESHAPED:-$RESHAPED}"
node "$tools/resolve-imports.mjs" > "$tools/imports.log" 2>&1
grep -E 'left a hunk|still named|^[0-9]' "$tools/imports.log"
echo "== $(git log -1 --format=%s REBASE_HEAD)"
git diff --name-only --diff-filter=U | while read -r f; do echo "$(grep -c '^<<<<<<<' "$f") $f"; done
