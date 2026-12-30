# Sourced by every script. Optional: PORT_BASE, RUN, STUN_HOST, F10_GATEWAY_BIN.
HARNESS=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
REPO=$(cd "$HARNESS/../.." && pwd -P)
# Below the kernel's ephemeral ports (32768 up): any program's socket may take one of those in the middle of a run.
PORT_BASE=${PORT_BASE:-21100}
RUN=${RUN:-${XDG_CACHE_HOME:-$HOME/.cache}/f10-rtc-attacks/run-$PORT_BASE}
mkdir -p "$RUN"; RUN=$(cd "$RUN" && pwd -P)   # the gateway refuses a --state behind a symlink
NTFY_PORT=$((PORT_BASE+1)); PROXY_PORT=$((PORT_BASE+2)); PORT_A=$((PORT_BASE+3)); PORT_B=$((PORT_BASE+4))
# The gateway refuses loopback STUN. A container bridge is reachable from this machine only, so it comes first.
if [ -z "${STUN_HOST:-}" ]; then
  for dev in docker0 podman0; do
    STUN_HOST=$(ip -4 -o addr show dev "$dev" 2>/dev/null | sed -n 's/.* inet \([0-9.]*\).*/\1/p;q')
    [ -z "$STUN_HOST" ] || break
  done
  [ -n "$STUN_HOST" ] || STUN_HOST=$(ip -4 route get 192.0.2.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p')
fi
: "${STUN_HOST:?no IPv4 address besides loopback; set STUN_HOST}"
STUN_PORT=$((PORT_BASE+10))   # honest local STUN; +11..+19 are for hostile STUN servers and sinks
WEB_PORT=$((PORT_BASE+20))    # browser suite: web host, and the attacker's site on the next port
# A *dev* gateway build (`run --dev`); a mutation run points this at its own build.
F10_GATEWAY_BIN=${F10_GATEWAY_BIN:-$REPO/packages/host-files/gateway/result/bin/f10-gateway}
NTFY_IMAGE=docker.io/binwiederhier/ntfy:v2.39.0@sha256:0d9454429e6ae94723076da75068319e9ad6a9a0d1a4cf73004ba9f21a48e16d
export NTFY_IMAGE REPO HARNESS PORT_BASE RUN STUN_HOST NTFY_PORT PROXY_PORT PORT_A PORT_B STUN_PORT WEB_PORT F10_GATEWAY_BIN
