#!/usr/bin/env bash
# Cuts an F10 Code Linux release: builds the AppImage in Ubuntu 24.04, publishes it to the update
# feed, then tags the commit. Runbook: docs/operations/06_f10-release.md.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/f10-release.sh [options]

  --version V      Release version (default: <last upstream vX.Y.Z tag>-f10.<commits since it>)
  --feed-url URL   Feed URL baked into the app (default: https://f10code.app/releases)
  --dest PATH      rclone destination of the feed (default: r2:${F10_R2_BUCKET:-f10code}/releases);
                   a local directory serves as a test feed
  --out DIR        Build output directory (default: release/f10-<version>)
  --skip-build     Publish what --out already holds
  --no-tag         Do not tag the commit or push the tag (test releases)

An r2: destination needs F10_R2_ENDPOINT (the bucket's S3 API URL without the bucket, such as
https://<account>.eu.r2.cloudflarestorage.com), F10_R2_ACCESS_KEY_ID and F10_R2_SECRET_ACCESS_KEY.
EOF
}

version="" feed_url="https://f10code.app/releases" dest="" out="" skip_build=false tag=true
while (($#)); do
  case "$1" in
    --version) version="$2"; shift 2 ;;
    --feed-url) feed_url="${2%/}"; shift 2 ;;
    --dest) dest="${2%/}"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --skip-build) skip_build=true; shift ;;
    --no-tag) tag=false; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

repo="$(git rev-parse --show-toplevel)"
cd "$repo"
log() { printf '\n==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

[[ -z "$(git status --porcelain)" ]] || die "the working tree has changes; commit or stash them first"
sha="$(git rev-parse HEAD)"
# N counts commits since the last stable upstream tag. Nightly tags would not work: several share
# one base version, so a rebase onto a newer nightly would lower N.
git fetch -q origin 'refs/tags/v*:refs/tags/v*' || true
described="$(git describe --tags --long --match 'v[0-9]*' --exclude 'v*-*' HEAD)" ||
  die "no stable upstream tag (vX.Y.Z) is reachable from HEAD"
upstream="$(sed -E 's/^v(.*)-[0-9]+-g[0-9a-f]+$/\1/' <<<"$described")"
version="${version:-$upstream-f10.$(sed -E 's/^.*-([0-9]+)-g[0-9a-f]+$/\1/' <<<"$described")}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-f10\.[0-9]+$ ]] || die "version $version is not X.Y.Z-f10.N"
out="${out:-release/f10-$version}"

dest="${dest:-r2:${F10_R2_BUCKET:-f10code}/releases}"
if [[ "$dest" == r2:* ]]; then
  : "${F10_R2_ENDPOINT:?}" "${F10_R2_ACCESS_KEY_ID:?}" "${F10_R2_SECRET_ACCESS_KEY:?}"
  # rclone reads its remote from the environment, so keys never reach argv or a config file.
  export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
    RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
    RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
    RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
  rclone lsf --max-depth 1 "$dest/" >/dev/null || die "cannot list $dest; check the R2 endpoint and keys"
fi

# electron-updater only moves to a higher version. A folder above the published version is unreachable
# until the feed names it, so a retry after a failed upload may overwrite it.
published="$(rclone cat "$dest/latest-linux.yml" 2>/dev/null | sed -n 's/^version: //p' || true)"
if [[ -n "$published" ]]; then
  as_sortable() { sed 's/-f10\./\./' <<<"$1"; }
  highest="$(printf '%s\n%s\n' "$(as_sortable "$published")" "$(as_sortable "$version")" | sort -V | tail -1)"
  [[ "$published" != "$version" && "$highest" == "$(as_sortable "$version")" ]] ||
    die "$version is not newer than the published $published"
fi

log "F10 Code $version (upstream $upstream) from ${sha:0:10}; feed $feed_url → $dest"

if ! $skip_build; then
  log "Building in Ubuntu 24.04"
  podman build -q -t f10code-release-linux -f scripts/f10-release.Containerfile \
    --build-arg NODE_VERSION="$(node -p 'require("./package.json").engines.node')" \
    --build-arg PNPM_VERSION="$(node -p 'require("./package.json").packageManager.split("@")[1]')" \
    --build-arg VITE_PLUS_VERSION="$(sed -nE 's/^  vite-plus: ([0-9][^ ]*)$/\1/p' pnpm-workspace.yaml)" \
    scripts >/dev/null
  rm -rf "$out" && mkdir -p "$out"
  # The image builds from a clean checkout of HEAD; volumes keep pnpm, Electron and cargo caches.
  podman run --rm --security-opt label=disable \
    -v "$repo:/src:ro" -v "$(realpath "$out"):/out" \
    -v f10code-release-home:/root -v f10code-release-cargo:/usr/local/cargo/registry \
    -e SHA="$sha" -e VERSION="$version" -e T3CODE_DESKTOP_UPDATE_URL="$feed_url" \
    f10code-release-linux bash -euo pipefail -c '
      git config --global --add safe.directory "*"
      git init -q /build && cd /build
      git fetch -q --depth 1 file:///src "$SHA" && git checkout -q FETCH_HEAD
      CI=true vp install --frozen-lockfile
      node scripts/build-desktop-artifact.ts --platform linux --target AppImage --arch x64 \
        --build-version "$VERSION" --output-dir /out'
fi

appimage="$out/F10-Code-x86_64.AppImage"
feed="$out/latest-linux.yml"
[[ -f "$appimage" && -f "$feed" ]] || die "$out lacks F10-Code-x86_64.AppImage or latest-linux.yml"
[[ "$(sed -n 's/^version: //p' "$feed")" == "$version" ]] || die "$feed is not for $version"
artifacts=("$appimage")
for extra in "$out"/*.deb "$out"/*.blockmap; do [[ -f "$extra" ]] && artifacts+=("$extra"); done

log "Publishing"
# Files go first, the stable download link next, and the feed last, so a client never reads a feed
# that names a missing file. Each release keeps its own folder, so the old feed's files stay intact.
for file in "${artifacts[@]}"; do
  rclone copyto --header-upload "Cache-Control: public, max-age=31536000, immutable" \
    "$file" "$dest/$version/$(basename "$file")"
done
rclone copyto --header-upload "Cache-Control: no-cache" "$appimage" "$dest/F10-Code-x86_64.AppImage"
sed -E "s#^(  - url|path): #&$version/#" "$feed" >"$out/latest-linux.published.yml"
rclone copyto --header-upload "Cache-Control: no-cache" \
  "$out/latest-linux.published.yml" "$dest/latest-linux.yml"

if [[ "$dest" == r2:* ]]; then
  served="$(curl -fsS -H 'Cache-Control: no-cache' "$feed_url/latest-linux.yml" | sed -n 's/^version: //p')"
  [[ "$served" == "$version" ]] || die "$feed_url/latest-linux.yml serves '$served', expected $version"
  curl -fsSI "$feed_url/$version/F10-Code-x86_64.AppImage" >/dev/null ||
    die "$feed_url/$version/F10-Code-x86_64.AppImage is not reachable"
fi

if $tag; then
  log "Tagging f10/v$version"
  git tag -a "f10/v$version" -m "F10 Code $version (upstream $upstream)" "$sha"
  git push fork "f10/v$version"
fi
log "Released F10 Code $version"
