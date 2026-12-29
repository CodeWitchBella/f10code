#!/usr/bin/env bash
# Honest pair + dial + getConfig through a real gateway and Node, with two controls (common/smoke.ts). Run it first.
set -uo pipefail
. "$(dirname "$0")/../env.sh"
C=$HARNESS/common
"$C/teardown.sh"; trap '"$C/teardown.sh"' EXIT
"$C/stun-up.sh" honest $STUN_PORT honest
"$C/ntfy-up.sh" > "$RUN/ntfy-up.log" 2>&1 || { cat "$RUN/ntfy-up.log"; exit 1; }
"$C/servers-up.sh" || exit 1
node "$C/smoke.ts"
