#!/usr/bin/env bash
# Installs the harness's own pinned werift and links the packages it tests from this checkout.
set -euo pipefail
. "$(dirname "$0")/env.sh"
NM=$HARNESS/node_modules
[ -d "$REPO/packages/client-runtime/node_modules" ] || { echo "install the repository's packages first: vp i" >&2; exit 1; }
[ -f "$NM/werift/package.json" ] || (cd "$HARNESS" && npm ci --ignore-scripts --no-audit --no-fund)
mkdir -p "$NM/@t3tools" "$NM/@hpke"
for p in contracts shared client-runtime; do ln -sfn "$REPO/packages/$p" "$NM/@t3tools/$p"; done
ln -sfn "$(readlink -f "$REPO/packages/client-runtime/node_modules/effect")" "$NM/effect"
ln -sfn "$(readlink -f "$REPO/packages/shared/node_modules/@hpke/core")" "$NM/@hpke/core"
