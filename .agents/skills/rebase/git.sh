#!/usr/bin/env bash
# git with the rebase's settings for this one command, so nothing is written to the repository's
# shared config, which other worktrees' merges read. Usage: git.sh rebase NEW_BASE
# Run it from a copy outside the tree: mid-rebase the checkout may hold another version of these files.
set -euo pipefail
tools=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

# The vm-catalog name also overrides the driver an older version of this skill left in the shared
# config, whose info/attributes line would win over this file's.
cat >"$tools/attributes" <<'ATTRIBUTES'
apps/*/src/i18n/translations/*.json merge=vm-catalog
pnpm-lock.yaml merge=f10-keep-upstream
ATTRIBUTES

# In a rebase %A is upstream's side, so a driver that does nothing keeps upstream's file.
# diff3 markers carry the base, which resolve-imports.mjs needs.
exec git \
  -c core.attributesFile="$tools/attributes" \
  -c merge.vm-catalog.driver="node '$tools/merge-catalog.mjs' %O %A %B %P" \
  -c merge.f10-keep-upstream.driver=true \
  -c merge.conflictStyle=diff3 \
  -c rerere.enabled=true \
  "$@"
