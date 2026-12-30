#!/usr/bin/env bash
# ci.sh <folder>: runs the suites on stdin one after the other, each line as `[NAME=value...] <suite> [arguments]`, with
# STRICT, and goes on after a failure. .github/workflows/f10-rtc-attacks.yml calls it.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd -P); failed=0 i=0
while read -r -a line; do
  [ ${#line[@]} -gt 0 ] || continue
  i=$((i+1)); run=$1/$i; mkdir -p "$run"; vars=()
  while [[ ${line[0]} == *=* ]]; do vars+=("${line[0]}"); line=("${line[@]:1}"); done
  title="${vars[*]} ${line[*]}"; title=${title# }
  echo "::group::$title"; SECONDS=0
  env STRICT=1 RUN="$run" "${vars[@]}" "$here/run.sh" "${line[@]}" < /dev/null; code=$?
  echo "::endgroup::"
  result=$(cat "$run/strict-result.txt" 2> /dev/null || echo "STRICT it stopped before its rows")
  verdict=passed
  if [ $code != 0 ]; then verdict=FAILED; failed=1; echo "::error::$title: $(tail -1 <<< "$result")"; fi
  echo "$title: $verdict in $SECONDS s"
  printf '**%s**: %s in %s s\n~~~\n%s\n~~~\n' "$title" "$verdict" "$SECONDS" "${result:0:3000}" >> "${GITHUB_STEP_SUMMARY:-/dev/null}"
done
exit $failed
