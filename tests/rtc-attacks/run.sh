#!/usr/bin/env bash
# run.sh <suite> [arguments]: see README.md. Suites run where the F10-hosted ntfy and STUN names lead nowhere, with a
# podman service of their own; the start scripts refuse to run anywhere else.
set -uo pipefail
. "$(dirname "$0")/env.sh"
SUITES="smoke refusal signaling http stun pairing rpc fence browser"
usage() { echo "usage: $0 all | mutation <arguments> | ${SUITES// / | } [arguments]" >&2; exit 2; }
suite=${1:-}; [ $# -eq 0 ] || shift
script() { case $1 in smoke | refusal) echo "$HARNESS/common/$1.sh" ;; mutation) echo "$HARNESS/mutation/run.py" ;; *) echo "$HARNESS/$1/run.sh" ;; esac; }

if [ "$suite" = --all-inside ]; then
  failed=()
  one() { echo "=== $*"; local s=$1; shift; "$(script "$s")" "$@" || failed+=("$s"); }
  for s in smoke refusal signaling http stun pairing; do one $s; done
  one rpc props
  if [ -n "${SERVER_ARCHIVE:-}" ]; then one fence; TARGET=packaged one http; one rpc packaged; else echo "=== fence, http and rpc on a packaged server: NOT RUN (SERVER_ARCHIVE)"; fi
  if [ -n "${WEB_DIST:-}" ]; then one browser; else echo "=== browser: NOT RUN (WEB_DIST)"; fi
  echo "=== ${#failed[@]} failed: ${failed[*]:-none}"
  exit $(( ${#failed[@]} > 0 ))
fi

case " $SUITES mutation all " in *" $suite "*) ;; *) usage ;; esac
[ -n "$suite" ] || usage
case "${STRICT:+strict} $suite" in "strict all" | "strict mutation") echo "STRICT takes one suite" >&2; exit 2 ;; esac
if [ "$suite" = mutation ]; then case ${1:-list} in list | check) exec "$HARNESS/mutation/run.py" "$@" ;; esac; fi
"$HARNESS/setup.sh" || exit 1
if [ "$suite" != mutation ] && [ ! -x "$F10_GATEWAY_BIN" ]; then echo "no gateway at $F10_GATEWAY_BIN: run \`vp run gateway\`" >&2; exit 1; fi

# Outside the blocked view: the service reads its image from the account's own store.
export F10_REAL_PODMAN PODMAN_DIR
F10_REAL_PODMAN=$(command -v podman) || { echo "podman is missing" >&2; exit 1; }
"$F10_REAL_PODMAN" image exists "$NTFY_IMAGE" || "$F10_REAL_PODMAN" pull "$NTFY_IMAGE" || exit 1
PODMAN_DIR=$RUN/podman
"$HARNESS/common/private-podman/service.sh" > "$RUN/podman-service.log" 2>&1 &
service=$!
trap 'kill "$service" 2>/dev/null; wait "$service" 2>/dev/null' EXIT
# On a fresh, busy machine the first start takes longer than 5 seconds.
for _ in $(seq 1 600); do [ ! -S "$PODMAN_DIR/xdg/svc.sock" ] && kill -0 "$service" 2>/dev/null || break; sleep 0.1; done
[ -S "$PODMAN_DIR/xdg/svc.sock" ] || { echo "the private podman service didn't start:" >&2; cat "$RUN/podman-service.log" >&2; exit 1; }

if [ "$suite" = all ]; then command=("$HARNESS/run.sh" --all-inside); else command=("$(script "$suite")" "$@"); fi
run() { PATH="$HARNESS/common/private-podman/bin:$PATH" "$HARNESS/common/block-names.sh" "${command[@]}"; }
if [ -z "${STRICT:-}" ]; then run; exit; fi
# As CI runs it: also a row that says NOT RUN, or that never came, fails.
name=$suite; [ "$suite" != rpc ] || name="rpc ${1:-}"; [ "${TARGET:-dev}" = dev ] || name="$TARGET $name"
run 2>&1 | tee "$RUN/strict.txt"; code=${PIPESTATUS[0]}
node "$HARNESS/common/strict.ts" "$name" "$RUN/strict.txt" "$code" | tee "$RUN/strict-result.txt"
exit "${PIPESTATUS[0]}"
