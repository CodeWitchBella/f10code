#!/usr/bin/env bash
# A podman API service with its own containers and pause process, so that a run never opens the account's. It reads
# images from the account's store. run.sh starts it, outside block-names.sh, and stops it.
set -e
D=${PODMAN_DIR:?}; rm -f "$D/xdg/svc.sock"; mkdir -p "$D"/{root,run,tmp,xdg}; chmod 700 "$D/xdg"
images=$("$F10_REAL_PODMAN" info --format '{{.Store.GraphRoot}}')
printf '[storage]\ndriver = "overlay"\n' > "$D/storage.conf"
if command -v chcon > /dev/null; then chcon -t user_tmp_t "$D/xdg" 2> /dev/null || true; fi   # SELinux: as /run/user is labelled
unset DBUS_SESSION_BUS_ADDRESS
XDG_RUNTIME_DIR=$D/xdg CONTAINERS_STORAGE_CONF=$D/storage.conf exec "$F10_REAL_PODMAN" --root "$D/root" --runroot "$D/run" --tmpdir "$D/tmp" \
  --storage-driver overlay --storage-opt "additionalimagestore=$images" --cgroup-manager=cgroupfs \
  system service --time=0 "unix://$D/xdg/svc.sock"
