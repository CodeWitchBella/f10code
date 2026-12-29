#!/usr/bin/env bash
# One world (ntfy + gateways A/B + local STUN), one script, teardown: run-suite.sh <script.ts>.
# The suites' run.sh scripts call this; PORT_BASE and RUN name the world.
set -uo pipefail
. "$(dirname "$0")/../env.sh"
C=$HARNESS/common
"$C/teardown.sh"; trap '"$C/teardown.sh"' EXIT
[ "${NO_STUN:-0}" = 1 ] || "$C/stun-up.sh" honest $STUN_PORT honest
"$C/ntfy-up.sh" > "$RUN/ntfy-up.log" 2>&1 || { cat "$RUN/ntfy-up.log"; exit 1; }
"$C/servers-up.sh" || exit 1
node "$HARNESS/$1" 2>&1 | tee "$RUN/run.log"
exit ${PIPESTATUS[0]}
