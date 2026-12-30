#!/usr/bin/env bash
# Stops only what this run started: PIDs in $RUN/servers/*.pid (checked against
# their command line) and $RUN/pids/*, and the ntfy container by its captured ID. Never by pattern.
. "$(dirname "$0")/../env.sh"
stop() { local pid=$1
  [ -d /proc/$pid ] || return 0
  kill "$pid" 2>/dev/null; for i in $(seq 1 50); do [ -d /proc/$pid ] || break; sleep 0.2; done
  [ -d /proc/$pid ] && kill -9 "$pid" 2>/dev/null; echo "stopped $pid"; }
# The gateway isn't dumpable, so /proc/<pid>/cwd is unreadable: its own command line must name this
# run's state folder instead. Stopping it stops the Node it started.
for f in "$RUN"/servers/*.pid; do
  [ -f "$f" ] || continue; pid=$(cat "$f"); state=$RUN/servers/base-$(basename "$f" .pid)/gateway
  if [ -d /proc/$pid ]; then
    if tr '\0' '\n' < /proc/$pid/cmdline | grep -qxF -- "$state"; then stop "$pid"
    else echo "NOT stopped: PID $pid is not this run's gateway"; fi
  fi
  rm -f "$f"
done
for f in "$RUN"/pids/*; do [ -f "$f" ] || continue; stop "$(cat "$f")"; rm -f "$f"; done
if [ -f "$RUN/ntfy/container-id" ]; then
  podman stop -t 2 "$(cat "$RUN/ntfy/container-id")" >/dev/null 2>&1 && echo "stopped ntfy $(cut -c1-12 "$RUN/ntfy/container-id")"
  rm -f "$RUN/ntfy/container-id"
fi
