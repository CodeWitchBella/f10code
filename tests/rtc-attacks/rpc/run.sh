#!/usr/bin/env bash
# The gateway's rpc channel with the production connection stack (rpc/client.ts): rpc/run.sh <props|slow|flood|bench|packaged>.
# HOOK: query for rpc/hook.mjs, which edits the server's sources as they load (default for props: expire=12).
set -uo pipefail
. "$(dirname "$0")/../env.sh"
case ${1:?props, slow, flood, bench or packaged} in props) HOOK=${HOOK:-expire=12} ;; esac
[ -z "${HOOK:-}" ] || export NODE_ARGS="--import file://$HARNESS/rpc/hook.mjs?$HOOK"
if [ "$1" = packaged ]; then
  : "${SERVER_ARCHIVE:?set SERVER_ARCHIVE to the unpacked server archive}"; export SERVER_ARCHIVE F10_GATEWAY_BIN=$SERVER_ARCHIVE/f10-gateway
  "$HARNESS/common/teardown.sh"; trap '"$HARNESS/common/teardown.sh"' EXIT
  rm -rf "$RUN/servers/base-a" "$RUN/servers/server-a.log"; mkdir -p "$RUN/servers"
  node "$HARNESS/rpc/packaged.ts"; exit
fi
exec "$HARNESS/common/run-suite.sh" "rpc/$1.ts"
