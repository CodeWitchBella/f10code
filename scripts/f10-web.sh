#!/usr/bin/env bash
# Publishes the hosted web app. Runbook: docs/operations/06_f10-release.md#hosted-web-app.
set -euo pipefail

usage() {
  cat <<'EOF'
usage: f10-web.sh <command>

  publish <build>                 Upload Nightly's hosted build of apps/web (VITE_HOSTED_APP_CHANNEL
                                  set) to nightly.f10code.app
  stage <dir> <version>           Stage a stable build, <dir>/web.tar, for f10-release.sh promote
  publish-pending                 Upload the web app of the newest promoted build to
                                  app.f10code.app

F10_WEB_FEED is the site's root (default web:f10code-nightly, or web:f10code-app for publish-pending)
and F10_FEED the release bucket's (default r2:f10code-dl); local directories serve as test feeds.
All need F10_R2_ENDPOINT. The site needs F10_NIGHTLY_WEB_R2_ACCESS_KEY_ID and
F10_NIGHTLY_WEB_R2_SECRET_ACCESS_KEY, or for publish-pending F10_STABLE_WEB_R2_ACCESS_KEY_ID and
F10_STABLE_WEB_R2_SECRET_ACCESS_KEY; the release bucket F10_R2_ACCESS_KEY_ID and
F10_R2_SECRET_ACCESS_KEY. Publishing to a web: feed checks what F10_WEB_URL (default the site's
address) serves.
EOF
}

# The site's root; each command that writes one sets it.
feed=""
web_url=""
releases="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code-dl}}"
releases="${releases%/}"

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
is_r2() { [[ "$feed" == web:* ]]; }

use_site() {
  local key="$3" secret="$4"
  feed="${F10_WEB_FEED:-$1}"
  feed="${feed%/}"
  web_url="${F10_WEB_URL:-$2}"
  is_r2 || return 0
  : "${F10_R2_ENDPOINT:?}" "${!key:?}" "${!secret:?}"
  # rclone reads its remote from the environment, so keys never reach argv or a config file.
  export RCLONE_CONFIG_WEB_TYPE=s3 RCLONE_CONFIG_WEB_PROVIDER=Cloudflare RCLONE_CONFIG_WEB_NO_CHECK_BUCKET=true \
    RCLONE_CONFIG_WEB_ENDPOINT="$F10_R2_ENDPOINT" \
    RCLONE_CONFIG_WEB_ACCESS_KEY_ID="${!key}" RCLONE_CONFIG_WEB_SECRET_ACCESS_KEY="${!secret}"
  rclone lsf --max-depth 1 "$feed/" >/dev/null || die "cannot list $feed; check the R2 endpoint and keys"
}

use_releases() {
  if [[ "$releases" == r2:* ]]; then
    : "${F10_R2_ENDPOINT:?}" "${F10_R2_ACCESS_KEY_ID:?}" "${F10_R2_SECRET_ACCESS_KEY:?}"
    export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
      RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
      RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
  fi
  rclone lsf --max-depth 1 "$releases/" >/dev/null || die "cannot list $releases"
}

status() { curl -sS --retry 3 -o /dev/null -w '%{http_code}' "$@"; }

check_served() {
  local build="$1" asset path headers
  # The rewrite rule and the header rule live in the Cloudflare dashboard, where a mistake
  # shows only here.
  for path in / /settings/general /projects/a.b; do
    curl -fsS --retry 3 -H 'Cache-Control: no-cache' "$web_url$path" | cmp -s - "$build/index.html" ||
      die "$web_url$path does not serve this build; check the URL rewrite rule"
  done
  headers="$(curl -fsSI --retry 3 "$web_url/")"
  grep -qiE "^content-security-policy:.*frame-ancestors 'none'" <<<"$headers" ||
    die "$web_url may be framed by other sites; check the response header rule"
  asset="$(cd "$build" && find assets -maxdepth 1 -name 'index-*.js' | head -1)"
  [[ -n "$asset" && "$(status "$web_url/$asset")" == 200 ]] || die "$web_url/$asset is not reachable"
  [[ "$(status "$web_url/assets/missing.js")" == 404 ]] || die "$web_url answers for files it does not have"
}

check_build() {
  local build="$1"
  [[ -f "$build/index.html" && -d "$build/assets" ]] || die "$build is not a web build"
  grep -q 'http-equiv="Content-Security-Policy"' "$build/index.html" ||
    die "$build has no security policy; build it with VITE_HOSTED_APP_CHANNEL"
  # Builds staged before the app moved to its host's root only work under /app.
  [[ "$(jq -r .start_url "$build/manifest.webmanifest")" == / ]] ||
    die "$build was not built to live at its host's root"
}

upload() {
  local build="$1"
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
  rclone copyto --ignore-times --header-upload "Cache-Control: no-cache" \
    --header-upload "Content-Type: text/html; charset=utf-8" "$build/index.html" "$feed/index.html"
  ! is_r2 || check_served "$build"
}

cmd_publish() {
  local build="$1"
  check_build "$build"
  use_site web:f10code-nightly https://nightly.f10code.app \
    F10_NIGHTLY_WEB_R2_ACCESS_KEY_ID F10_NIGHTLY_WEB_R2_SECRET_ACCESS_KEY
  upload "$build"
}

cmd_stage() {
  local dir="$1" version="$2"
  [[ -f "$dir/web.tar" ]] || die "$dir/web.tar is missing"
  use_releases
  # All of dir, as f10-staged.sh listed it.
  rclone sync "$dir" "$releases/staging/v$version/web"
  log "Staged the web app of $version"
}

cmd_publish_pending() {
  local listing version v
  local -a versions
  use_releases
  # The feed answers, so an error here is a pending/ that was never made.
  listing="$(rclone lsf --dirs-only "$releases/web/pending/" 2>/dev/null)" || listing=""
  mapfile -t versions < <(sed -n 's#^v\(.*\)/$#\1#p' <<<"$listing" | sort -V)
  if ((${#versions[@]} == 0)); then
    log "No web app is waiting to be published"
    return
  fi
  version="${versions[-1]}"
  # Not local: the trap runs after this function.
  pending_dir="$(mktemp -d)"
  trap 'rm -rf "$pending_dir"' EXIT
  mkdir "$pending_dir/staged" "$pending_dir/build"
  rclone copy "$releases/web/pending/v$version/" "$pending_dir/staged"
  if [[ "$releases" == r2:* ]]; then
    "$(dirname "$0")/f10-staged.sh" check "$pending_dir/staged" "$version" web
  fi
  tar -xf "$pending_dir/staged/web.tar" -C "$pending_dir/build"
  check_build "$pending_dir/build"
  use_site web:f10code-app https://app.f10code.app \
    F10_STABLE_WEB_R2_ACCESS_KEY_ID F10_STABLE_WEB_R2_SECRET_ACCESS_KEY
  upload "$pending_dir/build"
  for v in "${versions[@]}"; do
    rclone purge "$releases/web/pending/v$v"
  done
}

case "${1:-}" in
  publish) [[ $# -eq 2 ]] || { usage >&2; exit 2; }; cmd_publish "$2" ;;
  stage) [[ $# -eq 3 ]] || { usage >&2; exit 2; }; cmd_stage "$2" "$3" ;;
  publish-pending) [[ $# -eq 1 ]] || { usage >&2; exit 2; }; cmd_publish_pending ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
