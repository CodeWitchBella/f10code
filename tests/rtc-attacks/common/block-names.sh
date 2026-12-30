#!/usr/bin/env bash
# common/block-names.sh <command...>: runs it where ntfy.f10code.app and stun.f10code.app resolve to unroutable
# addresses only (IPv4 and IPv6), and exits 97 without running it if they don't. Only this command's own view of
# /etc/hosts changes. Never call the account's podman in here: it can't join its user namespace from this one, takes
# running containers for dead and deletes their pid files. run.sh puts private-podman/ in its place.
export F10_BLOCK_HOSTS; F10_BLOCK_HOSTS=$(mktemp -p "${XDG_RUNTIME_DIR:?}" f10-hosts.XXXXXX) || exit 97
{ cat /etc/hosts; for n in ntfy.f10code.app stun.f10code.app app.f10code.app f10code.app; do echo "192.0.2.1 $n"; echo "100::1 $n"; done; } > "$F10_BLOCK_HOSTS"
exec unshare --map-current-user --keep-caps --mount bash -c '
mount --bind "$F10_BLOCK_HOSTS" /etc/hosts && rm -f "$F10_BLOCK_HOSTS" || exit 97
unset F10_BLOCK_HOSTS
for n in ntfy.f10code.app stun.f10code.app; do for db in ahosts ahostsv4 hosts; do
  got=$(getent $db $n | cut -d" " -f1 | sort -u | grep -vxE "192\.0\.2\.1|100::1")
  [ -z "$got" ] || { echo "$n is not blocked: $got" >&2; exit 97; }
done; done
exec setpriv --ambient-caps=-all --inh-caps=-all "$@"' in "$@"
