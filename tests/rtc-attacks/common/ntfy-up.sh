#!/usr/bin/env bash
# ntfy in podman with server.yml.tmpl, ACLs and environment tier (TIER=0 skips the tier;
# EXEMPT_ENV=1 exempts env IPs). Writes $RUN/ntfy/container-id and token-{a,b}.txt.
set -euo pipefail
. "$(dirname "$0")/../env.sh"
N=$RUN/ntfy; rm -rf "$N"; mkdir -p "$N/etc" "$N/lib"
sed "s/@PROXY_PORT@/$PROXY_PORT/" "$HARNESS/common/server.yml.tmpl" > "$N/etc/server.yml"
[ "${EXEMPT_ENV:-0}" = "1" ] && echo 'visitor-request-limit-exempt-hosts: "10.1.0.1,10.1.0.2"' >> "$N/etc/server.yml"
CID=$(podman run -d --rm -p 127.0.0.1:$NTFY_PORT:80 -v "$N/etc:/etc/ntfy:Z" -v "$N/lib:/var/lib/ntfy:Z" "$NTFY_IMAGE" serve)
echo "$CID" > "$N/container-id"
for i in $(seq 1 300); do curl -fsS http://127.0.0.1:$NTFY_PORT/v1/health >/dev/null 2>&1 && break; sleep 0.2; done
X() { podman exec -e NTFY_PASSWORD=harness-pw "$CID" ntfy "$@"; }
X access everyone 'f10-in-*' write-only
X access everyone 'f10-reply-*' read-only
[ "${TIER:-1}" = "1" ] && X tier add --ignore-exists --name="F10 environment" --message-limit=20000 --reservation-limit=0 f10-environment
for e in a b; do
  X user add --role=user env-$e
  [ "${TIER:-1}" = "1" ] && X user change-tier env-$e f10-environment
  X access env-$e "f10-in-px$e-*" read-only
  X access env-$e 'f10-reply-*' write-only
  X token add env-$e | grep -o 'tk_[a-z0-9]*' > "$N/token-$e.txt"
done
echo "ntfy up: ${CID:0:12} on :$NTFY_PORT"
