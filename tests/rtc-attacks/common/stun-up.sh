#!/usr/bin/env bash
# Starts a local STUN server: stun-up.sh <name> <port> [honest|fake=ip:port|silent|garbage]. PID in $RUN/pids/<name>.
. "$(dirname "$0")/../env.sh"
mkdir -p "$RUN/pids"
node "$HARNESS/common/stun-server.mjs" "$STUN_HOST" "$2" "${3:-honest}" > "$RUN/stun-$1.log" 2>&1 &
echo $! > "$RUN/pids/stun-$1"
