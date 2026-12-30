#!/usr/bin/env bash
# Pairing and reconnect signaling: the four independent parts of attacks.ts side by side, each in its own world
# (PORT_BASE, +60, +120, +180). ONLY=<regex> (must match ^honest); PARTS="revoke flood" runs some.
# CONTROL=1 runs the rows' controls instead (they must FAIL).
set -uo pipefail
. "$(dirname "$0")/../env.sh"
OUT=$RUN; BASE=$PORT_BASE; i=0; pids=()
# A cold Node costs seconds of CPU, and several at once made the timed rows flaky: two parts at a time.
for part in ${PARTS:-signaling pairing revoke flood}; do
  while [ "$(jobs -rp | wc -l)" -ge "${JOBS:-2}" ]; do sleep 1; done
  (export PART=$part PORT_BASE=$((BASE + 60*i)) RUN=$OUT/signaling-$part
   unset NTFY_PORT PROXY_PORT PORT_A PORT_B STUN_PORT WEB_PORT
   exec "$HARNESS/common/run-suite.sh" signaling/attacks.ts > "$OUT/run-signaling-$part.log" 2>&1) &
  pids+=($!); i=$((i+1))
done
rc=0; for p in "${pids[@]}"; do wait "$p" || rc=1; done
for part in ${PARTS:-signaling pairing revoke flood}; do echo "## part: $part"; cat "$OUT/signaling-$part/results.txt" || rc=1; done | tee "$OUT/results-signaling.txt"
exit $rc
