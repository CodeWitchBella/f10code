#!/usr/bin/env bash
# After resolving a stop: stage, refuse leftover markers, commit without the hook, continue, show the next stop.
. "$(git rev-parse --path-format=absolute --git-common-dir)/f10-rebase/refs"
left=$(git diff --name-only --diff-filter=U)
[ -z "$left" ] || { printf 'UNRESOLVED:\n%s\n' "$left"; exit 1; }
git add -u
git diff --cached | grep -nE '^\+(<<<<<<<|\|{7}|>>>>>>>)' && exit 1
# The pre-commit formatter fails on a half-rebased tree.
git diff --cached --quiet || git commit --quiet --no-verify -C REBASE_HEAD || exit 1
GIT_EDITOR=true bash "$tools/git.sh" rebase --continue 2>&1 | grep -vE 'rerere|preimage|resolution' | tail -4
if [ -d "$(git rev-parse --git-path rebase-merge)" ]; then bash "$tools/stop.sh"; fi
