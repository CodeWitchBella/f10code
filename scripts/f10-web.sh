#!/usr/bin/env bash
# Publishes the hosted web app. Runbook: docs/operations/06_f10-release.md#hosted-web-app.
set -euo pipefail

usage() {
  cat <<'EOF'
usage: f10-web.sh publish <build> <landing page>

Uploads a hosted build of apps/web (VITE_HOSTED_APP_CHANNEL set) and its site's landing page.

F10_WEB_FEED is the site's root (default web:f10code-nightly); a local directory serves as a test
feed. A web: feed needs F10_R2_ENDPOINT, F10_NIGHTLY_WEB_R2_ACCESS_KEY_ID and
F10_NIGHTLY_WEB_R2_SECRET_ACCESS_KEY, and publishing to it checks what F10_WEB_URL (default
https://nightly.f10code.app) serves.
EOF
}

feed="${F10_WEB_FEED:-web:f10code-nightly}"
feed="${feed%/}"
web_url="${F10_WEB_URL:-https://nightly.f10code.app}"

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
is_r2() { [[ "$feed" == web:* ]]; }

use_feed() {
  is_r2 || return 0
  : "${F10_R2_ENDPOINT:?}" "${F10_NIGHTLY_WEB_R2_ACCESS_KEY_ID:?}" "${F10_NIGHTLY_WEB_R2_SECRET_ACCESS_KEY:?}"
  # rclone reads its remote from the environment, so keys never reach argv or a config file.
  export RCLONE_CONFIG_WEB_TYPE=s3 RCLONE_CONFIG_WEB_PROVIDER=Cloudflare RCLONE_CONFIG_WEB_NO_CHECK_BUCKET=true \
    RCLONE_CONFIG_WEB_ENDPOINT="$F10_R2_ENDPOINT" \
    RCLONE_CONFIG_WEB_ACCESS_KEY_ID="$F10_NIGHTLY_WEB_R2_ACCESS_KEY_ID" \
    RCLONE_CONFIG_WEB_SECRET_ACCESS_KEY="$F10_NIGHTLY_WEB_R2_SECRET_ACCESS_KEY"
  rclone lsf --max-depth 1 "$feed/" >/dev/null || die "cannot list $feed; check the R2 endpoint and keys"
}

put_page() {
  rclone copyto --ignore-times --header-upload "Cache-Control: $3" \
    --header-upload "Content-Type: text/html; charset=utf-8" "$1" "$feed/$2"
}

status() { curl -sS --retry 3 -o /dev/null -w '%{http_code}' "$@"; }

check_served() {
  local build="$1" asset path headers
  # The rewrite rule for /app and the header rule live in the Cloudflare dashboard, where a mistake
  # shows only here.
  for path in /app /app/settings/general; do
    curl -fsS --retry 3 -H 'Cache-Control: no-cache' "$web_url$path" | cmp -s - "$build/index.html" ||
      die "$web_url$path does not serve this build; check the URL rewrite rule"
  done
  headers="$(curl -fsSI --retry 3 "$web_url/app")"
  grep -qiE "^content-security-policy:.*frame-ancestors 'none'" <<<"$headers" ||
    die "$web_url/app may be framed by other sites; check the response header rule"
  asset="$(cd "$build" && find assets -maxdepth 1 -name 'index-*.js' | head -1)"
  [[ -n "$asset" && "$(status "$web_url/$asset")" == 200 ]] || die "$web_url/$asset is not reachable"
  [[ "$(status "$web_url/assets/missing.js")" == 404 ]] || die "$web_url answers for files it does not have"
  [[ "$(status "$web_url/")" == 200 ]] || die "$web_url/ is not reachable"
}

cmd_publish() {
  local build="$1" landing="$2"
  [[ -f "$build/index.html" && -d "$build/assets" && -f "$landing" ]] || die "not a web build and a landing page"
  grep -q 'http-equiv="Content-Security-Policy"' "$build/index.html" ||
    die "$build has no security policy; build it with VITE_HOSTED_APP_CHANNEL"
  use_feed
  log "Publishing the web app to $feed"
  # The page goes last, so it never names a missing file. Old assets stay for tabs open since before.
  rclone copy --checksum --transfers 32 --checkers 32 \
    --header-upload "Cache-Control: public, max-age=31536000, immutable" "$build/assets" "$feed/assets"
  rclone copy --checksum --header-upload "Cache-Control: no-cache" --exclude '/assets/**' \
    --exclude '/.vite/**' --exclude /index.html --exclude /manifest.webmanifest "$build" "$feed"
  # Not in every system's list of file types.
  rclone copyto --ignore-times --header-upload "Cache-Control: no-cache" \
    --header-upload "Content-Type: application/manifest+json" \
    "$build/manifest.webmanifest" "$feed/manifest.webmanifest"
  put_page "$build/index.html" app.html no-cache
  put_page "$landing" index.html "public, max-age=300"
  ! is_r2 || check_served "$build"
}

case "${1:-}" in
  publish) [[ $# -eq 3 ]] || { usage >&2; exit 2; }; cmd_publish "$2" "$3" ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
