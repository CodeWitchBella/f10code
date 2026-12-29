#!/usr/bin/env bash
# Shows that the start script can't turn remote access on toward the F10-hosted servers: a fresh
# gateway (defaults: the hosted ntfy and STUN) must be REFUSED, also with only one of the two set to a
# local address, and must be let through (control) once both are. Remote stays off until then.
set -uo pipefail
. "$(dirname "$0")/../env.sh"; . "$HARNESS/common/gateway-lib.sh"
trap '"$HARNESS/common/teardown.sh"' EXIT
rm -rf "$S/base-a" "$S/server-a.log"; gw_start a $PORT_A; gw_wait a || exit 1
rc=0
remote() { gw_config a remote-enabled; }
check() { # name, wanted exit, wanted remote-enabled
  gw_enable_remote a 2> "$RUN/refusal.txt"; local got=$? v=PASS
  [ $got = $2 ] && [ "$(remote)" = $3 ] || { v=FAIL; rc=1; }
  echo "guard: $1 | exit $2, remote-enabled $3 | exit $got, remote-enabled $(remote) | $v"
}
check "hosted defaults" 1 false
gw a config set stun-url "stun:$STUN_HOST:$STUN_PORT" > /dev/null
check "local STUN, hosted ntfy" 1 false
gw a config set stun-url "" > /dev/null; gw a config set ntfy-url "http://127.0.0.1:$PROXY_PORT" > /dev/null
check "local ntfy, empty STUN" 1 false
gw a config set stun-url "stun:$STUN_HOST:$STUN_PORT" > /dev/null; gw a config set topic-prefix pxa > /dev/null
check "control: both local" 0 true
exit $rc
