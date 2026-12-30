#!/usr/bin/env bash
# HTTP over the "http" data channel. TARGET=dev (default): ntfy + gateways A/B + local STUN; needs
# a built apps/web/dist. TARGET=packaged: the server in SERVER_ARCHIVE=<unpacked server archive>, alone.
# ONLY=<regex>, SKIP_SLOW=1 (skips D4), CONTROL=1.
set -uo pipefail
. "$(dirname "$0")/../env.sh"
export TARGET=${TARGET:-dev}
if [ "$TARGET" = packaged ]; then : "${SERVER_ARCHIVE:?set SERVER_ARCHIVE to the unpacked server archive}"; export SERVER_ARCHIVE F10_GATEWAY_BIN=$SERVER_ARCHIVE/f10-gateway
else [ -d "$REPO/apps/web/dist/assets" ] || { echo "build apps/web first: (cd $REPO/apps/web && vp run build)"; exit 1; }; fi
packaged_world() {
  "$HARNESS/common/teardown.sh"; trap '"$HARNESS/common/teardown.sh"' EXIT
  rm -rf "$RUN/servers/base-a" "$RUN/servers/server-a.log"; mkdir -p "$RUN/servers"
  node "$HARNESS/http/attacks.ts" 2>&1 | tee "$RUN/run.log"; return ${PIPESTATUS[0]}
}
# Three independent groups of rows side by side, each in its own world (PORT_BASE, +60, +120).
OUT=$RUN; BASE=$PORT_BASE; i=0; pids=(); PARTS=${PARTS:-ab c de}
for part in $PARTS; do
  (export PART=$part PORT_BASE=$((BASE + 60*i)) RUN=$OUT/http-$TARGET-$part
   unset NTFY_PORT PROXY_PORT PORT_A PORT_B STUN_PORT WEB_PORT; . "$HARNESS/env.sh"
   if [ "$TARGET" = packaged ]; then packaged_world; else "$HARNESS/common/run-suite.sh" http/attacks.ts; fi) > "$OUT/run-http-$TARGET-$part.log" 2>&1 &
  pids+=($!); i=$((i+1))
done
rc=0; for p in "${pids[@]}"; do wait "$p" || rc=1; done
for part in $PARTS; do echo "## part: $part"; cat "$OUT/http-$TARGET-$part/results-http.txt" || rc=1; done | tee "$OUT/results-http-$TARGET.txt"
exit $rc
