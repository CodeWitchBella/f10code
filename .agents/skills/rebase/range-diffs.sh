#!/usr/bin/env bash
# Compares each of reshape.sh's commits with its rebased self, one file per commit, and prints one line
# each: `=` for unchanged, `!` for changed. One range-diff over all of them pairs the wrong commits.
# Usage: range-diffs.sh OLD_BASE RESHAPED NEW_BASE <empty or new folder>
set -euo pipefail

refuse() {
  echo "range-diffs: $1" >&2
  exit 2
}
(($# == 4)) || refuse "usage: range-diffs.sh OLD_BASE RESHAPED NEW_BASE <folder>"
old=$1 reshaped=$2 new=$3 out=$4
mkdir -p "$out"
[[ -z $(ls -A "$out") ]] || refuse "$out is not empty"
git merge-base --is-ancestor "$new" HEAD || refuse "HEAD is not on $new"

mapfile -t was < <(git rev-list --reverse "$old..$reshaped")
# Commits made after the rebase (pins, review fixes) come later and have no counterpart.
mapfile -t now < <(git rev-list --reverse "$new..HEAD")
now=("${now[@]:0:${#was[@]}}")
for i in "${!was[@]}"; do
  subject=$(git log -1 --format=%s "${was[i]}")
  [[ -n ${now[i]:-} && $(git log -1 --format=%s "${now[i]}") == "$subject" ]] ||
    refuse "'$subject' has no counterpart on HEAD: a commit was dropped, added or reordered"
  file=$out/$(printf '%02d' "$i").diff
  git range-diff --creation-factor=100 "${was[i]}~..${was[i]}" "${now[i]}~..${now[i]}" >"$file"
  same='!'
  [[ $(head -1 "$file") == *" = "* ]] && same='='
  printf '%s %s %s (%s lines)\n' "$same" "$file" "$subject" "$(wc -l <"$file")"
done
