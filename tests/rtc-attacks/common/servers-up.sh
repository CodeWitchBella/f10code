#!/usr/bin/env bash
# Environments A and B: a dev f10-gateway each, with Node ($REPO/apps/server) as its child, isolated
# state under $RUN/servers. STUN_URL overrides the STUN server (default: the suite's local one).
# Remote access goes on only through gw_enable_remote, which refuses any address that isn't local.
set -euo pipefail
. "$(dirname "$0")/../env.sh"
. "$HARNESS/common/gateway-lib.sh"
STUN=${STUN_URL:-stun:$STUN_HOST:$STUN_PORT}
case "$("$F10_GATEWAY_BIN" --version)" in *+dev*) ;; *) echo "F10_GATEWAY_BIN is not a dev build"; exit 1 ;; esac
for port in $PORT_A $PORT_B; do
  [ -z "$(ss -H -ltn "sport = :$port")" ] || { echo "port $port is taken; is an older run still up?"; exit 1; }
done
for n in a b; do
  rm -rf "$S/base-$n" "$S/server-$n.log"
  gw_start $n "$([ $n = a ] && echo $PORT_A || echo $PORT_B)"
done
for n in a b; do
  gw_wait $n
  gw $n config set stun-url "$STUN" > /dev/null
  gw $n config set ntfy-url "http://127.0.0.1:$PROXY_PORT" > /dev/null
  gw $n config set web-app-url "${WEB_APP_URL:-http://127.0.0.1:$WEB_PORT}" > /dev/null
  gw $n config set topic-prefix "px$n" > /dev/null
  gw $n config set ntfy-token --stdin < "$RUN/ntfy/token-$n.txt" > /dev/null
  gw_enable_remote $n
done
echo "gateways up: A=$(cat $S/a.pid):$PORT_A B=$(cat $S/b.pid):$PORT_B stun=$STUN"
