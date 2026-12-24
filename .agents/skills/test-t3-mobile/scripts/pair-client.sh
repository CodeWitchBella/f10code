#!/usr/bin/env bash
# Mints an end-to-end encrypted pairing link from the dev gateway and opens T3 Code Dev's Add
# Environment form. The app refuses encrypted links in deep links, so the link goes into a 0600
# file for the agent to fill into the form's Address field.

set -euo pipefail

usage() {
  echo "Usage: $0 <base-dir> <agent-device-command> <target-args...>" >&2
  exit 2
}

[[ $# -ge 2 ]] || usage

agent_device_command="$2"
repo_root="$(git rev-parse --show-toplevel)"
gateway="${F10_GATEWAY_BIN:-$repo_root/packages/host-files/gateway/result/bin/f10-gateway}"
# The same state rule as `vp run dev`; refuses the installed F10's gateway and any state no dev
# server started.
state="$(node "$repo_root/apps/server/scripts/dev-gateway-state.ts" "$1")"
shift 2

if ! pair_json="$("$gateway" pair --ttl 30m --label agent-mobile --json --state "$state")"; then
  echo "Could not mint a pairing link. Is \`vp run dev\` running under the dev gateway, with RTC" >&2
  echo "set up (.agents/skills/test-t3-app/scripts/rtc-up.sh)?" >&2
  exit 1
fi

link_dir="$HOME/.cache/f10-dev-rtc/links"
(umask 077 && mkdir -p "$link_dir")
chmod 700 "$link_dir"
link_file="$(umask 077 && mktemp "$link_dir/pair-XXXXXX")"
printf '%s' "$pair_json" | node -e '
  let input = "";
  process.stdin.on("data", (chunk) => (input += chunk));
  process.stdin.on("end", () => process.stdout.write(JSON.parse(input).url));
' > "$link_file"

if ! "$agent_device_command" open app.f10code.mobile.dev "f10code-dev://connections/new" "$@" \
  >/dev/null 2>&1; then
  echo "AgentDevice could not open the Add Environment form. Check the Device panel and retry." >&2
  exit 1
fi

ntfy_port="$(sed -n 's/.*[#&]nt=http:\/\/127\.0\.0\.1:\([0-9]*\).*/\1/p' "$link_file")"
echo "Opened Add Environment. The pairing link (30 min, one use) is in $link_file."
echo "Fill the Address field with it: $agent_device_command fill <ref> --text-stdin < $link_file"
if [[ -n "$ntfy_port" ]]; then
  echo "Android: run \`adb reverse tcp:$ntfy_port tcp:$ntfy_port\` first so the device reaches ntfy."
fi
echo "Delete the file once paired."
