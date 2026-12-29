#!/usr/bin/env bash
# STUN and candidate suite: ntfy + gateways A/B, local STUN servers and sinks (started by attacks.ts),
# rows A1–F2, teardown. ONLY=<regex> runs a subset (A1 always runs: it pairs).
set -uo pipefail
. "$(dirname "$0")/../env.sh"
C=$HARNESS/common
NO_STUN=1 "$C/run-suite.sh" stun/attacks.ts
