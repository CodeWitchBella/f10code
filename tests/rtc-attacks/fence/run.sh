#!/usr/bin/env bash
# The fence, the link to Node and local signaling, on a packaged server: SERVER_ARCHIVE=<unpacked server archive>.
# Four groups of rows side by side, each with its own gateway (PORT_BASE, +60, +120, +180).
# ONLY=<regex>, PARTS="link faults reach server", CONTROL=1 (every row that has a control must then FAIL).
set -uo pipefail
. "$(dirname "$0")/../env.sh"
: "${SERVER_ARCHIVE:?set SERVER_ARCHIVE to the unpacked server archive}"; export SERVER_ARCHIVE F10_GATEWAY_BIN=$SERVER_ARCHIVE/f10-gateway
OUT=$RUN; BASE=$PORT_BASE; i=0; pids=(); PARTS=${PARTS:-link faults reach server}
for part in $PARTS; do
  (export PART=$part PORT_BASE=$((BASE + 60*i)) RUN=$OUT/fence-$part
   unset NTFY_PORT PROXY_PORT PORT_A PORT_B STUN_PORT WEB_PORT; . "$HARNESS/env.sh"
   "$HARNESS/common/teardown.sh"; trap '"$HARNESS/common/teardown.sh"' EXIT
   rm -rf "$RUN/servers/base-a" "$RUN/servers/server-a.log"; mkdir -p "$RUN/servers"
   timeout -k 10 150 node "$HARNESS/fence/attacks.ts") > "$OUT/run-fence-$part.log" 2>&1 &
  pids+=($!); i=$((i+1))
done
rc=0; for p in "${pids[@]}"; do wait "$p" || rc=1; done
for part in $PARTS; do echo "## part: $part"; cat "$OUT/fence-$part/results-fence.txt" || rc=1; done | tee "$OUT/results-fence.txt"
exit $rc
