#!/usr/bin/env bash
# F10 Code's Linux release feed: the server archives and the feeds that name them (the desktop app
# is the Flatpak, scripts/f10-flatpak.sh). Each nightly build goes out at once; the stable build of the same
# commit waits in staging/ and becomes Stable once its nightly has been out for a week. CI runs
# this from .github/workflows/f10-release.yml and f10-promote.yml.
# Runbook: docs/operations/06_f10-release.md.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/f10-release.sh <command>

  version <nightly|stable> [ref]  The version a build of ref (default HEAD) takes
  publish <dir> <version> <sha>   Publish a nightly build of sha to the nightly feeds
  prepare <dir> <version> <sha> <nightly-version>
                                  Put what to stage of a nightly's commit's stable build in
                                  <dir>/staged, and the list to attest in <dir>/staged.sha256
  stage <dir> <version>           Stage a prepared build
  promote [version]               Promote the newest staged build whose nightly is a week old,
                                  or the named one at once
  hold <version>                  Keep a staged build from being promoted
  unhold <version>                Let it be promoted again
  status                          Published versions and staged builds

Each build dir holds references.txt, the deps/ keys, the spellcheck/ folder and the vm/rootfs/<hash>/ folder of each
architecture the build downloads from the bucket, one per line (`node scripts/f10-mirror.ts --list`,
then `echo "vm/rootfs/$(node scripts/f10-vm-rootfs.ts hash --arch x64)/"`, and arm64's). It goes
into the release's artifacts.json, the record a cleanup of old releases and files reads. Once
release-keys.txt lists a key, the dir also holds gateway-release.json and gateway-release.json.sig,
which each architecture's gateway installs itself from and SHA256SUMS lists; no command here
publishes a release without them.

promote copies the promoted build's unsigned Flatpak builds to flatpak/pending/v<version>/, for
scripts/f10-flatpak.sh publish-pending, and its server and VM launcher .debs to
apt/pending/v<version>/, for scripts/f10-apt.sh publish-pending, and its web app to
web/pending/v<version>/, for scripts/f10-web.sh publish-pending.

F10_FEED is the site root, with releases/ and staging/ under it (default r2:f10code-dl); a local
directory serves as a test feed. The website goes to the bucket f10code, behind f10code.app,
with a key of its own that only promote needs: F10_WEBSITE_R2_ACCESS_KEY_ID and
F10_WEBSITE_R2_SECRET_ACCESS_KEY. Any other feed keeps it beside its releases. An r2: feed needs F10_R2_ENDPOINT (the bucket's S3 API URL without
the bucket), F10_R2_ACCESS_KEY_ID and F10_R2_SECRET_ACCESS_KEY; publishing to it checks what
F10_SITE_URL (default https://dl.f10code.app) serves and tags the commit in GITHUB_REPOSITORY.
EOF
}

feed="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code-dl}}"
feed="${feed%/}"
# Only the real feed may replace the real website.
website_feed="$feed"
[[ "$feed" != r2:f10code-dl ]] || website_feed=website:f10code
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
website_url=https://f10code.app
upstream_url=https://github.com/pingdotgg/t3code.git
promote_after_days=7
# What a new build must hold. A staged one names its own in artifacts.json (staged_archs).
all_archs="x64 arm64"
immutable="Cache-Control: public, max-age=31536000, immutable"
signed_files=(gateway-release.json gateway-release.json.sig)
# A build is over 1 GB in a few large files, and one connection to R2 carries about 10 MB/s.
parallel=(--max-depth 1 --transfers 8 --s3-upload-concurrency 8 --s3-chunk-size 16M)

now() { date -u +%FT%TZ; }
log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
is_r2() { [[ "$feed" == r2:* ]]; }

use_feed() {
  if is_r2; then
    : "${F10_R2_ENDPOINT:?}" "${F10_R2_ACCESS_KEY_ID:?}" "${F10_R2_SECRET_ACCESS_KEY:?}"
    # rclone reads its remote from the environment, so keys never reach argv or a config file.
    export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
      RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
      RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
    rclone lsf --max-depth 1 "$feed/" >/dev/null || die "cannot list $feed; check the R2 endpoint and keys"
  fi
}

use_website_feed() {
  [[ "$website_feed" == website:* ]] || return 0
  : "${F10_WEBSITE_R2_ACCESS_KEY_ID:?}" "${F10_WEBSITE_R2_SECRET_ACCESS_KEY:?}"
  export RCLONE_CONFIG_WEBSITE_TYPE=s3 RCLONE_CONFIG_WEBSITE_PROVIDER=Cloudflare \
    RCLONE_CONFIG_WEBSITE_NO_CHECK_BUCKET=true RCLONE_CONFIG_WEBSITE_ENDPOINT="$F10_R2_ENDPOINT" \
    RCLONE_CONFIG_WEBSITE_ACCESS_KEY_ID="$F10_WEBSITE_R2_ACCESS_KEY_ID" \
    RCLONE_CONFIG_WEBSITE_SECRET_ACCESS_KEY="$F10_WEBSITE_R2_SECRET_ACCESS_KEY"
  rclone lsf --max-depth 1 "$website_feed/" >/dev/null || die "cannot list $website_feed; check the website's R2 keys"
}

exists() { [[ -n "$(rclone lsf "$1" 2>/dev/null)" ]]; }
yml_value() { sed -n "s/^$1: //p" "$2"; }
feed_version() { rclone cat "$feed/releases/$1" 2>/dev/null | sed -n 's/^version: //p' || true; }

# Versions only ever meet others of their own track: X.Y.Z-f10.N or X.Y.Z-nightly.YYYYMMDD.N.
sortable() { sed -E 's/-(f10|nightly)\./\./' <<<"$1"; }
newer_than() {
  [[ -z "$2" ]] && return 0
  [[ "$1" != "$2" && "$(printf '%s\n%s\n' "$(sortable "$1")" "$(sortable "$2")" | sort -V | tail -1)" == "$(sortable "$1")" ]]
}

tag_release() {
  is_r2 || return 0
  local repo="${GITHUB_REPOSITORY:?}" ref="refs/tags/f10/v$1"
  gh api "repos/$repo/git/ref/${ref#refs/}" >/dev/null 2>&1 ||
    gh api -X POST "repos/$repo/git/refs" -f ref="$ref" -f sha="$2" >/dev/null
  log "Tagged f10/v$1"
}

cmd_version() {
  local track="$1" ref="${2:-HEAD}" sha best="" best_count="" count tag_sha name
  sha="$(git rev-parse "$ref^{commit}")"
  # N counts commits since the nearest stable upstream tag. Nightly tags would not work: several
  # share one base version, so a rebase onto a newer nightly would lower N.
  while read -r tag_sha name; do
    git merge-base --is-ancestor "$tag_sha" "$sha" 2>/dev/null || continue
    count="$(git rev-list --count "$tag_sha..$sha")"
    if [[ -z "$best_count" || "$count" -lt "$best_count" ]]; then
      best="${name#refs/tags/v}" best="${best%^\{\}}" best_count="$count"
    fi
  done < <(git ls-remote --tags "$upstream_url" | grep -E 'refs/tags/v[0-9]+\.[0-9]+\.[0-9]+(\^\{\})?$')
  [[ -n "$best" ]] || die "no stable upstream tag (vX.Y.Z) is an ancestor of $ref"
  case "$track" in
    nightly) echo "$best-nightly.$(date -u +%Y%m%d).$best_count" ;;
    stable) echo "$best-f10.$best_count" ;;
    *) usage >&2; exit 2 ;;
  esac
}

# A complete build of each of archs: its server archives with their checksums, and the signed
# description of their gateways. sha is the build's commit where this checkout is at it, which makes
# the check stricter.
check_build() {
  local dir="$1" version="$2" archs="$3" sha="${4:-}" arch archive member gateway file files=()
  # A staged build's archs come back from the bucket: an empty list would check nothing.
  [[ " $archs " == *" x64 "* ]] || die "$version names no x64 build"
  # Listing them tells install.sh that the release is signed.
  for file in "${signed_files[@]}"; do [[ ! -e "$dir/$file" ]] || files+=("$file"); done
  if ((${#files[@]} > 0)); then
    # Every archive here goes up, so none may go unchecked because archs leaves it out.
    for archive in "$dir"/t3-*.tar.gz; do
      arch="${archive#"$dir/t3-$version-linux-"}"
      arch="${arch%.tar.gz}"
      [[ "$arch" =~ ^[a-z0-9]+$ ]] || die "$archive is not of $version"
      [[ " $archs " == *" $arch "* ]] || archs+=" $arch"
    done
  fi
  for arch in $archs; do
    [[ -f "$dir/t3-$version-linux-$arch.tar.gz" ]] || die "$dir/t3-$version-linux-$arch.tar.gz is missing"
  done
  [[ -f "$dir/SHA256SUMS" ]] || (cd "$dir" && sha256sum t3-*.tar.gz "${files[@]}" >SHA256SUMS)
  for file in "${files[@]}"; do
    grep -qE "^[0-9a-f]{64}  ${file//./\\.}\$" "$dir/SHA256SUMS" || die "$dir/SHA256SUMS does not list $file"
  done
  (cd "$dir" && sha256sum --quiet -c SHA256SUMS) || die "$dir/SHA256SUMS does not match its files"
  for arch in $archs; do
    archive="t3-$version-linux-$arch.tar.gz"
    # A packaged server starts only under the f10-gateway beside it (install.sh installs it).
    # grep reads the whole listing: with -q it would exit at the match and pipefail would see
    # tar's SIGPIPE.
    member="$(tar -tzf "$dir/$archive" | grep -E '^(\./)?[^/]+/f10-gateway$')" || die "$archive has no f10-gateway"
    [[ "$member" != *$'\n'* ]] || die "$archive has more than one f10-gateway"
    gateway="$(mktemp)"
    tar -xzOf "$dir/$archive" "$member" >"$gateway"
    "$(dirname "$0")/f10-gateway-release.sh" check "$gateway" "$dir" "$version" "$arch" ${sha:+"$sha"} ||
      { rm -f "$gateway"; exit 1; }
    rm -f "$gateway"
  done
}

# The architectures a staged build was released for. One without the field is x64 only: it was staged
# while nothing else was published, or holds an arm64 server from before arm64 could run VMs.
staged_archs() {
  local record="$1/artifacts.json"
  if [[ -f "$record" ]]; then jq -r '.architectures // ["x64"] | join(" ")' "$record"; else echo x64; fi
}

feeds() {
  local channel="$1" archs="$2" arch
  for arch in $archs; do
    case "$arch" in
      x64) echo "$channel-linux.yml" ;;
      *) echo "$channel-linux-$arch.yml" ;;
    esac
  done
}

# One feed per track and architecture, which install.sh and servers read (`version:`, and
# `databaseMigration:`: the highest migration the build's server knows, so a database a newer build
# migrated never moves to one that cannot open it). electron-builder wrote them with the AppImage
# before; an AppImage still installed reads the newer version, finds no file in the feed and shows
# an updater error (ERR_UPDATER_NO_FILES_PROVIDED) on each check (accepted, DECISIONS round 13).
write_feeds() {
  local dir="$1" version="$2" sha="$3" channel="$4" archs="$5" head yml
  head="$(git ls-tree --name-only "$sha" apps/server/src/persistence/Migrations/ |
    sed -nE 's#.*/([0-9]+)_[A-Za-z0-9_]+\.ts$#\1#p' | sort -n | tail -1)"
  [[ -n "$head" ]] || die "$sha has no server migrations"
  for yml in $(feeds "$channel" "$archs"); do
    printf 'version: %s\nreleaseDate: %s\ndatabaseMigration: %s\n' "$version" "$(now)" "$((10#$head))" >"$dir/$yml"
  done
}

# A staged build's feeds were written when it was staged.
check_feeds() {
  local dir="$1" version="$2" channel="$3" archs="$4" yml
  for yml in $(feeds "$channel" "$archs"); do
    [[ -f "$dir/$yml" ]] || die "$dir/$yml is missing"
    [[ "$(yml_value version "$dir/$yml")" == "$version" ]] || die "$dir/$yml is not for $version"
  done
}

check_references() {
  local file="$1/references.txt"
  [[ -f "$file" ]] || die "$file is missing"
  if grep -qvE '^(deps/[0-9a-f]{64}/[^/]+|spellcheck/v[0-9.]+/|vm/rootfs/[0-9a-f]{64}/)$' "$file"; then
    die "$file has a line that is no deps/ key and no spellcheck/ or vm/rootfs/ folder"
  fi
  [[ "$(grep '^vm/rootfs/' "$file" | sort -u | wc -l)" == "$(wc -w <<<"$all_archs")" ]] ||
    die "$file does not name one vm/rootfs/ folder for each of $all_archs"
  grep -q '^deps/' "$file" || die "$file names no deps/ key"
}

# artifacts.json records what a release references and when it was staged or published, so old
# releases and the deps/, spellcheck/ and vm/rootfs/ objects only they use can be found later.
write_record() {
  local dir="$1" version="$2" channel="$3" sha="$4" nightly="$5" field="$6"
  jq -n --arg version "$version" --arg channel "$channel" --arg commit "$sha" --arg nightly "$nightly" \
    --arg archs "$all_archs" --arg field "$field" --arg at "$(now)" --rawfile refs "$dir/references.txt" '
    ($refs | split("\n") | map(select(. != ""))) as $lines
    | {version: $version, channel: $channel, commit: $commit, architectures: ($archs | split(" "))}
    + (if $nightly == "" then {} else {nightly: $nightly} end)
    + {($field): $at,
       deps: [$lines[] | select(startswith("deps/"))],
       spellcheck: [$lines[] | select(startswith("spellcheck/"))],
       vmRootfs: [$lines[] | select(startswith("vm/rootfs/"))]}' >"$dir/artifacts.json"
}

# Version files go first, SHA256SUMS last among them, since servers treat a release whose checksums
# exist as published. The feeds follow, so a client never reads a feed that names a missing file. Each release keeps its own folder, so the old feed's files stay
# intact. install.sh only reads the feed and the website describes the Stable build, so they go
# last. Builds staged before a page of it was staged lack that page.
upload_release() {
  local dir="$1" version="$2" channel="$3" archs="$4" dest="$feed/releases" arch file yml served
  local -a files=(SHA256SUMS)
  for arch in $archs; do files+=("t3-$version-linux-$arch.tar.gz"); done
  # An unsigned release has none (check_build).
  for file in "${signed_files[@]}"; do [[ ! -f "$dir/$file" ]] || files+=("$file"); done
  rclone copy "${parallel[@]}" --header-upload "$immutable" \
    --include '/t3-*.tar.gz' --include /artifacts.json "${signed_files[@]/#/--include=/}" \
    "$dir" "$dest/v$version"
  rclone copyto --header-upload "$immutable" "$dir/SHA256SUMS" "$dest/v$version/SHA256SUMS"
  for yml in $(feeds "$channel" "$archs"); do
    rclone copyto --header-upload "Cache-Control: no-cache" "$dir/$yml" "$dest/$yml"
  done
  if [[ "$channel" == latest ]]; then
    rclone copyto --header-upload "Cache-Control: public, max-age=300" "$dir/install.sh" "$feed/install.sh"
    # Before the page that shows them.
    if [[ -d "$dir/img" ]]; then
      rclone copy --checksum --header-upload "Cache-Control: public, max-age=300" "$dir/img" "$website_feed/img"
    fi
    if [[ -f "$dir/index.html" ]]; then
      rclone copyto --header-upload "Cache-Control: public, max-age=300" "$dir/index.html" "$website_feed/index.html"
    fi
    # Its key is the URL's path, /legal, which has no extension to tell the type from.
    if [[ -f "$dir/legal.html" ]]; then
      rclone copyto --header-upload "Cache-Control: public, max-age=300" \
        --header-upload "Content-Type: text/html; charset=utf-8" "$dir/legal.html" "$website_feed/legal"
    fi
  fi

  is_r2 || return 0
  for yml in $(feeds "$channel" "$archs"); do
    served="$(curl -fsS -H 'Cache-Control: no-cache' "$site_url/releases/$yml" | sed -n 's/^version: //p')"
    [[ "$served" == "$version" ]] || die "$site_url/releases/$yml serves '$served', expected $version"
  done
  for file in "${files[@]}"; do
    curl -fsSI "$site_url/releases/v$version/$file" >/dev/null || die "$site_url/releases/v$version/$file is not reachable"
  done
  if [[ "$channel" == latest ]]; then
    curl -fsSI "$site_url/install.sh" >/dev/null || die "$site_url/install.sh is not reachable"
    curl -fsSI "$website_url/" >/dev/null || die "$website_url/ is not reachable"
    if [[ -d "$dir/img" ]]; then
      for file in "$dir"/img/*; do
        curl -fsSI "$website_url/img/${file##*/}" >/dev/null || die "$website_url/img/${file##*/} is not reachable"
      done
    fi
  fi
}

cmd_publish() {
  local dir="$1" version="$2" sha="$3" published
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}\.[0-9]+$ ]] || die "$version is not a nightly version"
  check_build "$dir" "$version" "$all_archs" "$sha"
  check_references "$dir"
  write_feeds "$dir" "$version" "$sha" nightly "$all_archs"
  use_feed
  # Servers only move to a higher version. A folder above the published version is unreachable
  # until the feed names it, so a retry after a failed upload may overwrite it.
  published="$(feed_version nightly-linux.yml)"
  newer_than "$version" "$published" || die "$version is not newer than the published nightly $published"
  log "Publishing nightly $version"
  write_record "$dir" "$version" nightly "$sha" "" publishedAt
  upload_release "$dir" "$version" nightly "$all_archs"
  tag_release "$version" "$sha"
}

cmd_prepare() {
  local dir="$1" version="$2" sha="$3" nightly="$4" staged="$1/staged" file
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-f10\.[0-9]+$ ]] || die "$version is not a stable version"
  check_build "$dir" "$version" "$all_archs" "$sha"
  check_references "$dir"
  write_feeds "$dir" "$version" "$sha" latest "$all_archs"
  cp "$(git rev-parse --show-toplevel)/scripts/f10-install.sh" "$dir/install.sh"
  cp "$(git rev-parse --show-toplevel)/vm-fork/site/index.html" "$dir/index.html"
  cp "$(git rev-parse --show-toplevel)/vm-fork/site/legal.html" "$dir/legal.html"
  rm -rf "$dir/img"
  cp -r "$(git rev-parse --show-toplevel)/vm-fork/site/img" "$dir/img"
  write_record "$dir" "$version" stable "$sha" "$nightly" stagedAt
  rm -rf "$staged"
  mkdir "$staged"
  cp -l "$dir"/t3-*.tar.gz "$dir"/latest-linux*.yml "$dir"/{install.sh,index.html,legal.html,artifacts.json,SHA256SUMS} "$staged/"
  cp -rl "$dir/img" "$staged/"
  # An unsigned release has none (check_build).
  for file in "${signed_files[@]}"; do [[ ! -f "$dir/$file" ]] || cp -l "$dir/$file" "$staged/"; done
  printf 'date=%s\nsha=%s\nnightly=%s\n' "$(date -u +%F)" "$sha" "$nightly" >"$staged/STAGED"
  "$(dirname "$0")/f10-staged.sh" list "$staged" "$version" release | tee "$dir/staged.sha256"
}

cmd_stage() {
  local dir="$1/staged" version="$2" stage published
  [[ -f "$dir/STAGED" ]] || die "$dir is not prepared"
  use_feed
  stage="$feed/staging/v$version"
  if exists "$stage/STAGED"; then
    log "$version is already staged"
    return
  fi
  published="$(feed_version latest-linux.yml)"
  newer_than "$version" "$published" || die "$version is not newer than the published $published"
  log "Staging $version (nightly $(staged_value nightly "$(<"$dir/STAGED")"))"
  rclone copy "${parallel[@]}" --exclude /STAGED "$dir" "$stage"
  rclone copy "$dir/img" "$stage/img"
  # Promotion only considers builds whose STAGED file exists, so it goes last.
  rclone copyto "$dir/STAGED" "$stage/STAGED"
}

staged_versions() { rclone lsf --dirs-only "$feed/staging/" 2>/dev/null | sed -n 's#^v\(.*\)/$#\1#p'; }
staged_value() { sed -n "s/^$1=//p" <<<"$2"; }

cmd_promote() {
  local requested="${1:-}" published cutoff version="" meta="" candidate candidate_meta tmp parts part archs
  local -a pending=(flatpak apt)
  use_feed
  published="$(feed_version latest-linux.yml)"
  cutoff="$(date -u -d "-$promote_after_days days" +%F)"
  for candidate in $(staged_versions); do
    candidate_meta="$(rclone cat "$feed/staging/v$candidate/STAGED" 2>/dev/null)" || continue
    if [[ -n "$requested" ]]; then
      [[ "$candidate" == "$requested" ]] || continue
    else
      exists "$feed/staging/v$candidate/HOLD" && continue
      [[ "$(staged_value date "$candidate_meta")" > "$cutoff" ]] && continue
      exists "$feed/releases/v$(staged_value nightly "$candidate_meta")/SHA256SUMS" || continue
    fi
    # Still staged although the feed names it: its promotion failed half-way, so finish it.
    [[ "$candidate" == "$published" ]] || newer_than "$candidate" "$published" || continue
    if [[ -z "$version" ]] || newer_than "$candidate" "$version"; then
      version="$candidate" meta="$candidate_meta"
    fi
  done
  if [[ -z "$version" ]]; then
    [[ -z "$requested" ]] || die "$requested is not staged or not newer than the published $published"
    log "Nothing to promote (Stable is ${published:-unpublished})"
    return
  fi

  # Before anything is out: the website goes up last.
  use_website_feed
  log "Promoting $version (nightly $(staged_value nightly "$meta"), staged $(staged_value date "$meta"))"
  tmp="$(mktemp -d)"
  parts="$(mktemp -d)"
  rclone copy --exclude /HOLD "$feed/staging/v$version/" "$tmp"
  # 0.1.16-f10.1033 was attested with these pictures but staged without them. The check below still
  # refuses any that differ. Remove this once that build is promoted.
  if [[ "$version" == 0.1.16-f10.1033 && ! -d "$tmp/img" ]]; then
    git archive HEAD:vm-fork/site img | tar -x -C "$tmp"
  fi
  for part in flatpak apt; do
    [[ -d "$tmp/$part" ]] || die "staging/v$version has no $part files: did its staging job fail, or is it still running?"
    mv "$tmp/$part" "$parts/"
  done
  # A failed web build holds no release back; f10code.app then keeps the web app it has.
  if [[ -d "$tmp/web" ]]; then
    mv "$tmp/web" "$parts/"
    pending+=(web)
  else
    echo "::warning::staging/v$version has no web app, so f10code.app/app stays as it is."
  fi
  if is_r2; then
    "$(dirname "$0")/f10-staged.sh" check "$tmp" "$version" release
    # Checked again before they are published. A bad one must stop here, before anything is out.
    for part in "${pending[@]}"; do
      "$(dirname "$0")/f10-staged.sh" check "$parts/$part" "$version" "$part"
    done
  fi
  # The date that let it through is the attested one.
  [[ "$(<"$tmp/STAGED")" == "$meta" ]] || die "staging/v$version/STAGED changed meanwhile"
  archs="$(staged_archs "$tmp")"
  check_build "$tmp" "$version" "$archs"
  check_feeds "$tmp" "$version" latest "$archs"
  # Promotion is the stable build's publish. Builds staged before records existed have none.
  if [[ -f "$tmp/artifacts.json" ]]; then
    jq --arg at "$(now)" '{version, channel, commit, nightly, stagedAt, publishedAt: $at} + .' \
      "$tmp/artifacts.json" >"$tmp/artifacts.json.new"
    mv "$tmp/artifacts.json.new" "$tmp/artifacts.json"
  else
    log "staging/v$version has no artifacts.json; releases/v$version gets none"
  fi
  upload_release "$tmp" "$version" latest "$archs"
  # The Flatpak, the apt repository and the web app go out in steps of their own, with keys of
  # their own; a failure there must not undo this promotion. Their builds wait in the bucket, outside
  # the staging purged below, until those steps succeed, which check them.
  for part in "${pending[@]}"; do
    rclone copy "$parts/$part" "$feed/$part/pending/v$version"
  done
  # Builds older than the one promoted can never be promoted.
  for candidate in $(staged_versions); do
    newer_than "$candidate" "$version" || rclone purge "$feed/staging/v$candidate"
  done
  rm -rf "$tmp" "$parts"
}

cmd_hold() {
  local version="$1" action="$2"
  use_feed
  exists "$feed/staging/v$version/STAGED" || die "$version is not staged"
  if [[ "$action" == hold ]]; then
    date -u +%FT%TZ | rclone rcat "$feed/staging/v$version/HOLD"
    log "Holding $version"
  else
    rclone deletefile "$feed/staging/v$version/HOLD" 2>/dev/null || true
    log "Released the hold on $version"
  fi
}

served() {
  local version
  version="$(feed_version "$1")"
  printf '%s' "$version"
  rclone cat "$feed/releases/v$version/artifacts.json" 2>/dev/null |
    jq -r '"  published \(.publishedAt)  \([.vmRootfs] | flatten | join(" "))  \(.deps | length) deps"' 2>/dev/null || true
}

cmd_status() {
  local version meta
  use_feed
  printf 'stable   %s\nnightly  %s\n' "$(served latest-linux.yml)" "$(served nightly-linux.yml)"
  for version in $(staged_versions); do
    meta="$(rclone cat "$feed/staging/v$version/STAGED" 2>/dev/null)" || meta="date=incomplete"
    printf 'staged   %s  %s  nightly %s%s\n' "$version" "$(staged_value date "$meta")" \
      "$(staged_value nightly "$meta")" "$(exists "$feed/staging/v$version/HOLD" && echo '  HELD')"
  done
}

case "${1:-}" in
  version) (($# >= 2)) || { usage >&2; exit 2; }; cmd_version "$2" "${3:-HEAD}" ;;
  publish) (($# == 4)) || { usage >&2; exit 2; }; cmd_publish "$2" "$3" "$4" ;;
  prepare) (($# == 5)) || { usage >&2; exit 2; }; cmd_prepare "$2" "$3" "$4" "$5" ;;
  stage) (($# == 3)) || { usage >&2; exit 2; }; cmd_stage "$2" "$3" ;;
  promote) (($# <= 2)) || { usage >&2; exit 2; }; cmd_promote "${2:-}" ;;
  hold | unhold) (($# == 2)) || { usage >&2; exit 2; }; cmd_hold "$2" "$1" ;;
  status) cmd_status ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
