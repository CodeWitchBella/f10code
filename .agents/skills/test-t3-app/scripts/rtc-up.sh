#!/usr/bin/env bash
# Local RTC for a running dev gateway: ntfy 2.41.0 in podman on loopback, a STUN server on a
# non-loopback address (the gateway refuses loopback STUN), and the gateway's settings pointed at
# them. Never the F10-hosted ntfy or STUN. Runs in the foreground; stopping it stops both.
set -euo pipefail
umask 077

usage() {
  echo "Usage: $0 <base-dir> <web-app-url>   (the dev server's T3 home and its Vite origin)" >&2
  exit 2
}
[[ $# -eq 2 ]] || usage

repo_root="$(git rev-parse --show-toplevel)"
gateway="${F10_GATEWAY_BIN:-$repo_root/packages/host-files/gateway/result/bin/f10-gateway}"
web_app_url="$2"
[[ -x "$gateway" ]] || { echo "No dev gateway at $gateway: run \`vp run gateway\`." >&2; exit 1; }
# The same state rule as `vp run dev`; refuses the installed F10's gateway and any state no dev
# server started.
state="$(node "$repo_root/apps/server/scripts/dev-gateway-state.ts" "$1")"
"$gateway" status --state "$state" >/dev/null ||
  { echo "Start the dev server (\`vp run dev\`) first; its gateway takes the settings." >&2; exit 1; }

stun_host="${STUN_HOST:-$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')}"
[[ -n "$stun_host" ]] || { echo "No non-loopback IPv4 address for STUN; set STUN_HOST." >&2; exit 1; }

container=""
stun_pid=""
cleanup() {
  [[ -n "$stun_pid" ]] && kill "$stun_pid" 2>/dev/null || true
  [[ -n "$container" ]] && podman stop --time 2 "$container" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 0' INT TERM HUP

# ntfy's user database, fresh each start. A run that was SIGKILLed left its container behind:
# podman wrote its ID to the cidfile before starting it, so stop exactly that one.
run="$HOME/.cache/f10-dev-rtc/$(printf %s "$state" | sha256sum | cut -c1-16)"
if [[ -s "$run/container" ]]; then
  podman rm --force --time 2 "$(<"$run/container")" >/dev/null 2>&1 || true
fi
rm -rf "$run"
mkdir -p "$run/ntfy"
container="$(podman run -d --rm --cidfile "$run/container" -p 127.0.0.1::80 \
  -v "$run/ntfy:/var/lib/ntfy:Z" \
  -e NTFY_AUTH_FILE=/var/lib/ntfy/user.db -e NTFY_AUTH_DEFAULT_ACCESS=deny-all \
  -e NTFY_CACHE_DURATION=1m -e NTFY_ENABLE_LOGIN=false -e NTFY_ENABLE_SIGNUP=false \
  docker.io/binwiederhier/ntfy:v2.41.0 serve)"
ntfy_url="http://$(podman port "$container" 80/tcp | head -n 1)"
for _ in $(seq 1 50); do
  curl -fsS "$ntfy_url/v1/health" >/dev/null 2>&1 && break
  sleep 0.2
done
curl -fsS "$ntfy_url/v1/health" >/dev/null || { echo "ntfy did not come up at $ntfy_url" >&2; exit 1; }

coproc STUN { exec node "$repo_root/.agents/skills/test-t3-app/scripts/stun-server.mjs" "$stun_host"; }
stun_pid="$STUN_PID"
read -r _ stun_address <&"${STUN[0]}"

config() { "$gateway" config set "$@" --state "$state" >/dev/null; }
config stun-url "stun:$stun_address"
config ntfy-url "$ntfy_url"
config web-app-url "$web_app_url"
# Locked while devices are paired; keep the one already set.
prefix="$("$gateway" config get --state "$state" | sed -n 's/^topic-prefix = //p')"
[[ -n "$prefix" ]] || { prefix=dev; config topic-prefix "$prefix"; }

# The spec's ACLs: devices write mailboxes and read replies anonymously; the environment reads
# its own mailboxes and writes replies with a token.
ntfy() { podman exec -e NTFY_PASSWORD="$(head -c 18 /dev/urandom | base64)" "$container" ntfy "$@" >/dev/null; }
ntfy access everyone 'f10-in-*' write-only
ntfy access everyone 'f10-reply-*' read-only
ntfy user add --role=user environment
ntfy access environment "f10-in-$prefix-*" read-only
ntfy access environment 'f10-reply-*' write-only
podman exec "$container" ntfy token add environment | grep -o 'tk_[a-z0-9]*' |
  "$gateway" config set ntfy-token --stdin --state "$state" >/dev/null
config remote-enabled true

echo "RTC ready: ntfy $ntfy_url (container ${container:0:12}), STUN $stun_address."
echo "Pair: $gateway pair --ttl 30m --state $state"
wait "$stun_pid"
