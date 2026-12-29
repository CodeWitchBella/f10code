#!/usr/bin/env bash
# Rebuilds the commits in BASE..HEAD as one commit per area below, in that order, with HEAD's
# tree, then moves the current branch there. Every path is in exactly one commit, so a rebase stops
# at most once per area and never twice for a file. Upstream files the fork deleted come first (their
# conflicts all have one answer, settle-deletions.sh), then files only the fork has (which can't
# conflict), then edits to upstream's files by folder. Each commit names the tip it was reshaped from,
# the upstream commit that tip was on and the commit that held its area there, so a line can be traced to its original commit while that
# tip is kept.
# Usage: reshape.sh <base>, on a branch other than main.
set -euo pipefail -f # -f: the area globs below match paths, not files here

refuse() {
  echo "reshape: $1; nothing was moved" >&2
  exit 1
}
(($# == 1)) || refuse "usage: reshape.sh <base>"
base=$(git rev-parse --verify --quiet "$1^{commit}") || refuse "'$1' is not a commit"
tip=$(git rev-parse --verify HEAD)
branch=$(git symbolic-ref --quiet --short HEAD) || refuse "HEAD is detached"
[[ $branch != main ]] || refuse "main is checked out, and this rewrites the current branch"
git merge-base --is-ancestor "$base" "$tip" || refuse "'$1' is not an ancestor of HEAD"
[[ -z $(git status --porcelain --untracked-files=no) ]] || refuse "there are uncommitted changes"

# subject|glob ...  A path goes to the first area with a matching glob (`*` crosses `/`). @D takes
# every upstream file the fork deleted and @A every file it added; a renamed file's two paths stay
# together with the edits, so the rebase can follow the rename.
areas=(
  "refactor: delete upstream files the fork doesn't use|@D"
  "feat: files only the fork has|@A"
  "feat(contracts): fork edits to contracts and shared packages|packages/contracts/* packages/provider-core/* packages/shared/* packages/client-runtime/*"
  "feat(server): fork edits to orchestration and providers|apps/server/src/orchestration-v2/* apps/server/src/provider/* apps/server/src/mcp/*"
  "feat(server): fork edits to the rest of the server|apps/server/* evals/*"
  "chore(i18n): fork translations|apps/*/src/i18n/translations/*"
  "feat(web): fork edits to the web app|apps/web/*"
  "feat(mobile): fork edits to the mobile apps|apps/mobile/* apps/mobile-nitro/*"
  "feat(desktop): fork edits to the desktop app|apps/desktop/* packages/ssh/*"
  "docs: fork edits to the docs and skills|docs/* .agents/* .claude/* *.md"
  "chore: fork edits to scripts, CI and config|*"
)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

areaFor() { # <status> <path>
  local i glob
  for i in "${!areas[@]}"; do
    for glob in ${areas[$i]#*|}; do
      # shellcheck disable=SC2053 # the glob is meant to match
      if [[ $glob == "@$1" || $2 == $glob ]]; then
        printf '%s\n' "$i"
        return
      fi
    done
  done
}

declare -A renamedTo=() renamedFrom=()
while IFS=$'\t' read -r _ from to; do
  renamedTo[$from]=$to
  renamedFrom[$to]=$from
done < <(git diff -M --diff-filter=R --name-status "$base" "$tip")
while IFS=$'\t' read -r status path; do
  if [[ -n ${renamedTo[$path]:-}${renamedFrom[$path]:-} ]]; then
    area=$(areaFor R "${renamedTo[$path]:-$path}")
  else
    area=$(areaFor "$status" "$path")
  fi
  printf '%s\n' "$path" >>"$work/files-$area"
done < <(git diff --no-renames --name-status "$base" "$tip")

export GIT_INDEX_FILE="$work/index"
git read-tree "$base"
parent=$base
for i in "${!areas[@]}"; do
  [[ -s $work/files-$i ]] || continue
  subject=${areas[$i]%%|*}
  # This area's commit from the last reshape, if any.
  previous=$(git log --format='%H %s' "$base..$tip" | awk -v s="$subject" 'substr($0, 42) == s && !h { h = $1 } END { print h }')
  cat >"$work/message-$i" <<MESSAGE
$subject

Reshaped from $tip
Upstream base: $base
${previous:+Previous fold: $previous
}
For the commit behind a line, run git blame on its file at the tip above (git log for a deleted
file). If that finds an earlier fold, repeat at the tip it names. origin keeps each tip as a
backup/ branch.
MESSAGE
  git restore --source="$tip" --staged --pathspec-from-file="$work/files-$i"
  parent=$(git commit-tree "$(git write-tree)" -p "$parent" -F "$work/message-$i")
done

if [[ $(git rev-parse "$parent^{tree}") != $(git rev-parse "$tip^{tree}") ]]; then
  refuse "the rebuilt tree differs from HEAD's"
fi
unset GIT_INDEX_FILE
git reset -q --soft "$parent"
git log --oneline "$base..HEAD"
