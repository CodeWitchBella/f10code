#!/usr/bin/env bash
# Rebuilds the commits in BASE..HEAD as one commit per area below, in that order, with HEAD's
# tree, then moves the current branch there. Every path is in exactly one commit, so a rebase stops
# at most once per area and never twice for a file. Upstream files the fork deleted come first (their
# conflicts all have one answer, settle-deletions.sh), then files only the fork has (which can't
# conflict), then edits to upstream's files by folder. Each commit lists the subjects it folds; a
# list an earlier reshape made under another area's name moves to the area with most of its files.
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

declare -A areaOf=()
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
  areaOf[$path]=$area
  printf '%s\n' "$path" >>"$work/files-$area"
done < <(git diff --no-renames --name-status "$base" "$tip")

isArea() {
  local area
  for area in "${areas[@]}"; do [[ $1 == "${area%%|*}" ]] && return 0; done
  return 1
}

declare -A listArea=()
while read -r c s; do
  isArea "$s" && continue
  counts=()
  while IFS= read -r path; do
    i=${areaOf[$path]:-}
    [[ -z $i ]] || counts[i]=$((${counts[i]:-0} + 1))
  done < <(git diff-tree -r --no-commit-id --name-only "$c")
  most=0
  for i in "${!counts[@]}"; do
    if ((counts[i] > most)); then
      most=${counts[i]}
      listArea[$c]=$i
    fi
  done
done < <(git log --format='%H %s' --grep='^Folded commits:$' "$base..$tip")

export GIT_INDEX_FILE="$work/index"
git read-tree "$base"
parent=$base
for i in "${!areas[@]}"; do
  [[ -s $work/files-$i ]] || continue
  subject=${areas[$i]%%|*}
  mapfile -t files <"$work/files-$i"
  # This area's message from the last reshape, if any, plus each other commit that touched it.
  message=$subject
  while read -r c s; do
    [[ $s == "$subject" ]] && message=$(git log -1 --format=%B "$c") && break
  done < <(git log --format='%H %s' "$base..$tip")
  folded=""
  while read -r c s; do
    isArea "$s" && continue
    if [[ -z ${listArea[$c]:-} ]]; then
      folded+=$'\n'"- $s"
    elif [[ ${listArea[$c]} == "$i" ]]; then
      folded+=$'\n'$(git log -1 --format=%B "$c" | sed -n '/^Folded commits:$/,$ { /^- /p }')
    fi
  done < <(git log --reverse --format='%H %s' "$base..$tip" -- "${files[@]}")
  if [[ -n $folded ]]; then
    grep -qx 'Folded commits:' <<<"$message" || message+=$'\n\nFolded commits:'
    message+=$folded
  fi
  printf '%s\n' "$message" >"$work/message-$i"
  git restore --source="$tip" --staged --pathspec-from-file="$work/files-$i"
  parent=$(git commit-tree "$(git write-tree)" -p "$parent" -F "$work/message-$i")
done

if [[ $(git rev-parse "$parent^{tree}") != $(git rev-parse "$tip^{tree}") ]]; then
  refuse "the rebuilt tree differs from HEAD's"
fi
unset GIT_INDEX_FILE
git reset -q --soft "$parent"
git log --oneline "$base..HEAD"
