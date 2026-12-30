#!/usr/bin/env bash
# Browser suite: browser/run.sh [cr] [ff] (default both). PARTS="sw rtc", ONLY=<regex>. Each browser and part gets its
# own world (PORT_BASE, +60, ...), two at a time. WEB_DIST: apps/web built with VITE_HOSTED_APP_CHANNEL=nightly; a normal
# build looks for a server at its own origin. OLD_CHROME: a Chrome ≤ 148 for the DTLS 1.2 row.
set -uo pipefail
. "$(dirname "$0")/../env.sh"
export WEB_DIST=${WEB_DIST:?set WEB_DIST to a hosted build of apps/web (README.md)}
export OLD_CHROME=${OLD_CHROME:-${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}/chromium-1208/chrome-linux64/chrome}
[ -f "$WEB_DIST/f10-sw.js" ] || { echo "no f10-sw.js in $WEB_DIST"; exit 1; }
if [ "${1:-}" = --world ]; then
  C=$HARNESS/common
  "$C/teardown.sh"; trap '"$C/teardown.sh"' EXIT
  mkdir -p "$RUN/pids"
  # The build's security policy and its default allow one ntfy server: here, this world's proxy.
  rm -rf "$RUN/web"; cp -r "$WEB_DIST" "$RUN/web"
  grep -rlZ 'https://ntfy\.f10code\.app' "$RUN/web" | xargs -0 -r sed -i "s#https://ntfy\.f10code\.app#http://127.0.0.1:$PROXY_PORT#g"
  node "$HARNESS/browser/web-host.mjs" "$RUN/web" "$WEB_PORT" "$((WEB_PORT+1))" > "$RUN/web-host.log" 2>&1 &
  echo $! > "$RUN/pids/web-host"
  "$C/stun-up.sh" honest $STUN_PORT honest
  "$C/ntfy-up.sh" > "$RUN/ntfy-up.log" 2>&1 || { cat "$RUN/ntfy-up.log"; exit 1; }
  "$C/servers-up.sh" || exit 1
  timeout -k 10 400 node "$HARNESS/browser/br.ts"; exit
fi
[ $# -gt 0 ] || set -- cr ff
OUT=$RUN; BASE=$PORT_BASE; i=0; pids=(); names=()
for b in "$@"; do for part in ${PARTS:-sw rtc}; do
  while [ "$(jobs -rp | wc -l)" -ge "${JOBS:-2}" ]; do sleep 1; done
  (export BROWSER=$b PART=$part PORT_BASE=$((BASE + 60*i)) RUN=$OUT/$b-$part
   unset NTFY_PORT PROXY_PORT PORT_A PORT_B STUN_PORT WEB_PORT
   exec "$HARNESS/browser/run.sh" --world) > "$OUT/run-$b-$part.log" 2>&1 &
  pids+=($!); names+=("$b-$part"); i=$((i+1))
done; done
rc=0; for p in "${pids[@]}"; do wait "$p" || rc=1; done
for n in "${names[@]}"; do echo "## $n"; cat "$OUT/$n/results-browser.txt" || { rc=1; tail -5 "$OUT/run-$n.log"; }; done | tee "$OUT/results-browser.txt"
exit $rc
