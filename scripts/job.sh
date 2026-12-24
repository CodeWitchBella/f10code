#!/usr/bin/env bash
# Runs slow commands so nobody polls logs or guesses how long to sleep, and keeps heavy jobs of all
# threads on this computer from slowing each other down.
#
#   job.sh run [--heavy | --alone] <name> <command...>
#       Runs the command, logs to <jobs>/<name>/log, prints the log's end and exits as the command did.
#       Start it with your harness's background option if it may take longer than a foreground call.
#       --heavy  takes one of the computer's 2 heavy slots first (Rust, Nix, Gradle or app builds, big test runs).
#       --alone  takes both, for benchmarks and timing-sensitive captures.
#       A name works once per checkout. The command is run as given: use `bash -c '...'` for pipes, `env A=b ...` for variables.
#   job.sh wait <name> [seconds, default 590] [regex]
#       Returns the moment the job ends or dies, or its log matches the regex (a server that is ready).
#       Exits as the job did; 0 when the regex matched; 124 when the time ran out; 125 when it died.
#   job.sh slots
#       Who has the heavy slots.
#
# Don't put emulators, VMs or dev servers in a slot: they'd keep it for as long as they live.
# Jobs live in $F10_JOBS (default ~/.cache/f10-jobs/<checkout>), the slots in ~/.cache/f10-heavy. Needs Linux's flock.
set -uo pipefail

checkout=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
jobs=${F10_JOBS:-$HOME/.cache/f10-jobs/$(basename "$checkout")}
slots=${F10_HEAVY_SLOTS:-$HOME/.cache/f10-heavy}
tail_lines=${LINES_SHOWN:-25}

die() { echo "job.sh: $1" >&2; exit 2; }
command -v flock >/dev/null || die "needs flock; run the command directly instead"
job_dir() {
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || die "a job's name has only letters, digits, '.', '_' and '-': '$1'"
  dir=$jobs/$1
}
# The start and command show a waiter whose job this is, when its own `run` was refused for a taken name.
report() {
  echo "== $name: $1 (started $(date -r "$dir/command" '+%F %T'): $(cut -c1-200 "$dir/command"))"
  echo "== log: $dir/log"
  tail -n "$tail_lines" "$dir/log" | cut -c1-400
}

cmd_run() {
  local mode="" child="" code started queued
  case ${1:-} in --heavy | --alone) mode=${1#--}; shift ;; esac
  [[ $# -ge 2 ]] || die "usage: job.sh run [--heavy | --alone] <name> <command...>"
  name=$1; shift; job_dir "$name"
  # Before the name is taken and before a queue: often `vp`, missing from the agent's PATH.
  type -P -- "$1" >/dev/null || { echo "job.sh: there is no command '$1' (PATH: $PATH); nothing was run" >&2; exit 127; }
  mkdir -p "$jobs" "$slots"
  mkdir "$dir" 2>/dev/null || die "the name $name is taken; nothing was run, pick another"
  # The kernel drops this lock however the runner ends, so `wait` needs no PID. The command must not
  # inherit it or a slot: a daemon it leaves behind (Gradle, adb) would hold them.
  exec 7>"$dir/lock"; flock 7
  : >"$dir/log"; printf '%q ' "$@" >"$dir/command"
  trap '[[ -z "$child" ]] || kill -TERM "$child" 2>/dev/null; code=143; stopped=1' TERM INT HUP
  local stopped=""

  queued=$SECONDS
  if [[ -n "$mode" && -n "${F10_HEAVY_HELD:-}" ]]; then
    [[ "$mode" == heavy || "$F10_HEAVY_HELD" == alone ]] || die "--alone inside a --heavy job would wait for itself"
  elif [[ "$mode" == alone ]]; then
    exec 8>>"$slots/1" 9>>"$slots/2"
    until flock -w 1 8 || [[ -n "$stopped" ]]; do :; done
    until flock -w 1 9 || [[ -n "$stopped" ]]; do :; done
    echo "$name (alone), since $(date +%T): $PWD" | tee "$slots/1.owner" >"$slots/2.owner"
  elif [[ "$mode" == heavy ]]; then
    exec 8>>"$slots/1" 9>>"$slots/2"
    while [[ -z "$stopped" ]]; do
      if flock -n 8; then exec 9>&-; owner=1; break; fi
      if flock -n 9; then exec 8>&-; owner=2; break; fi
      sleep 1
    done
    [[ -n "$stopped" ]] || echo "$name, since $(date +%T): $PWD" >"$slots/$owner.owner"
  fi
  queued=$((SECONDS - queued))

  started=$SECONDS
  if [[ -z "$stopped" ]]; then
    F10_HEAVY_HELD=${mode:-${F10_HEAVY_HELD:-}} "$@" >>"$dir/log" 2>&1 7>&- 8>&- 9>&- &
    child=$!
    wait "$child"; code=$?
    # A trapped signal ends `wait` before the command has ended.
    [[ -z "$stopped" ]] || { wait "$child"; code=143; }
  fi
  echo "$code" >"$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"
  report "exit $code after $((SECONDS - started)) s$([[ $queued -lt 2 ]] || echo ", queued $queued s for a heavy slot")"
  exit "$code"
}

cmd_wait() {
  [[ $# -ge 1 ]] || die "usage: job.sh wait <name> [seconds] [regex]"
  name=$1; job_dir "$name"
  local limit=${2:-590} regex=${3:-} end code
  [[ "$limit" =~ ^[0-9]+$ ]] || die "'$limit' is not a number of seconds"
  end=$((SECONDS + limit))
  # The runner may have been started in the same moment.
  until [[ -e "$dir/command" ]]; do
    ((SECONDS < end && SECONDS < 10)) || die "there is no job $name in $jobs"
    sleep 0.2
  done
  while :; do
    if [[ -n "$regex" ]] && grep -qE -- "$regex" "$dir/log"; then report "log matches '$regex'"; exit 0; fi
    # Shared, so several waiters don't block each other. Without a regex this sleeps until the end.
    if [[ -n "$regex" ]]; then flock -s -w 0.5 "$dir/lock" true; else flock -s -w "$limit" "$dir/lock" true; fi && break
    ((SECONDS < end)) || { report "still running after $limit s"; exit 124; }
  done
  if [[ -e "$dir/exit" ]]; then code=$(<"$dir/exit"); report "exit $code"; exit "$code"; fi
  report "died without an exit code; its command may still be running"
  exit 125
}

cmd_slots() {
  mkdir -p "$slots"
  local n
  for n in 1 2; do
    if flock -n "$slots/$n" true; then echo "slot $n: free"; else echo "slot $n: $(cat "$slots/$n.owner" 2>/dev/null)"; fi
  done
}

case ${1:-} in
  run | wait | slots) action=$1; shift; "cmd_$action" "$@" ;;
  *) sed -n '2,/^set /p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 2 ;;
esac
