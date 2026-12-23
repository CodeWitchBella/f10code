#!/usr/bin/env bash
# F10 Code's apt repository: builds the VM launcher's and the server's .debs, and publishes them to
# the signed repository f10code.app/apt serves. The desktop app is Flatpak only; the repository has
# no app .deb since phase 6 (a host that installed one keeps its last version). CI runs this from
# .github/workflows/f10-release.yml and f10-promote.yml.
# Runbook: docs/operations/06_f10-release.md#apt-repository.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/f10-apt.sh <command>

  build-launcher <version> <out-dir>
                                Build f10code-vm-launcher_<version>_amd64.deb from the pinned
                                launcher, downloaded from f10code.app/deps/ or built with Nix
  build-server <version> <server-archive.tar.gz> <out-dir> [signed-dir]
                                Build f10code-server_<version>_amd64.deb from the Linux server
                                archive (t3 and f10-gateway in /usr/lib/f10code-server, the
                                gateway's AppArmor profile, Depends: passt), with the signed
                                description of its gateway in signed-dir, which stage and publish
                                insist on once the gateway trusts release keys
  stage <dir> <version>         Put a stable build's .debs (server and launcher) beside its staged
                                release, for promotion to pick up
  publish <dir> <version> <nightly|stable>
                                Make suite nightly or stable list the server's and the launcher's
                                .deb in dir, signed
  publish-pending               Publish the newest promoted build waiting in apt/pending/ to suite
                                stable, then drop it and any older waiting builds

F10_FEED is the site root (default r2:f10code), as for scripts/f10-release.sh, with the same
F10_R2_* keys. build-launcher reads the launcher's sha256 from F10_LAUNCHER_SHA256, or else from
`node scripts/f10-vm-host.ts list`. publish needs F10_APT_GPG_PRIVATE_KEY, the repository's
ASCII-armored private key without a passphrase, whose public key must be
packaging/apt/f10code-archive-keyring.asc. Publishing to R2 checks what F10_SITE_URL (default
https://f10code.app) serves.
EOF
}

root="$(cd "$(dirname "$0")/.." && pwd)"
packaging="$root/packaging/apt"
public_key="$packaging/f10code-archive-keyring.asc"
feed="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code}}"
feed="${feed%/}"
site_url="${F10_SITE_URL:-https://f10code.app}"
launcher_package=f10code-vm-launcher
server_package=f10code-server
immutable="Cache-Control: public, max-age=31536000, immutable"
fresh="Cache-Control: no-cache"

# Global, for the EXIT traps that remove them.
work=""
pending_dir=""

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
is_r2() { [[ "$feed" == r2:* ]]; }

check_suite() { [[ "$1" == nightly || "$1" == stable ]] || die "$1 is neither nightly nor stable"; }

# Every - as ~, which dpkg sorts below the release it precedes (as electron-builder wrote the app
# .debs the repository once had, so versions keep rising across that change).
deb_version() { printf '%s' "${1//-/\~}"; }

use_feed() {
  if is_r2; then
    : "${F10_R2_ENDPOINT:?}" "${F10_R2_ACCESS_KEY_ID:?}" "${F10_R2_SECRET_ACCESS_KEY:?}"
    # rclone reads its remote from the environment, so keys never reach argv or a config file.
    export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
      RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
      RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
  fi
}

has_public_key() { grep -qx -- '-----BEGIN PGP PUBLIC KEY BLOCK-----' "$public_key"; }

launcher_sha256() {
  local sha="${F10_LAUNCHER_SHA256:-}"
  if [[ -z "$sha" ]]; then
    sha="$(cd "$root" && node scripts/f10-vm-host.ts list |
      sed -n 's#^deps/\([0-9a-f]\{64\}\)/f10-vm-launch$#\1#p')"
  fi
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "no sha256 pin for f10-vm-launch (got '$sha')"
  printf '%s' "$sha"
}

# The mirrored bytes, or the flake's build of them; either way checked against the pin.
fetch_launcher() {
  local sha="$1" out="$2" built
  if curl -fsSL --retry 3 -o "$out" "$site_url/deps/$sha/f10-vm-launch" &&
    sha256sum --quiet -c - <<<"$sha  $out" 2>/dev/null; then
    log "Downloaded f10-vm-launch from $site_url/deps/$sha/"
    return
  fi
  log "$site_url/deps/$sha/f10-vm-launch is not served; building it with Nix"
  command -v nix >/dev/null || die "nix is not installed, and the launcher is not mirrored yet"
  built="$(nix build "$root/nix#f10-vm-launch" --no-link --print-out-paths)"
  [[ -f "$built" ]] || built="$built/bin/f10-vm-launch"
  cp "$built" "$out"
  sha256sum --quiet -c - <<<"$sha  $out" ||
    die "nix build ./nix#f10-vm-launch is not the published $sha"
}

cmd_build_launcher() {
  local version="$1" out_dir="$2" debver sha pkg deb
  debver="$(deb_version "$version")"
  sha="$(launcher_sha256)"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  pkg="$work/pkg"
  install -d -m 0755 "$pkg/DEBIAN" "$pkg/usr/libexec/f10-vm" "$pkg/etc/apparmor.d" \
    "$pkg/usr/lib/udev/rules.d" "$pkg/usr/share/doc/$launcher_package"
  fetch_launcher "$sha" "$work/f10-vm-launch"
  install -m 0755 "$work/f10-vm-launch" "$pkg/usr/libexec/f10-vm/f10-vm-launch"
  install -m 0644 "$packaging/vm-launcher/f10-vm-launch" "$pkg/etc/apparmor.d/f10-vm-launch"
  install -m 0644 "$packaging/vm-launcher/65-f10-vm-kvm.rules" "$pkg/usr/lib/udev/rules.d/65-f10-vm-kvm.rules"
  install -m 0644 "$root/LICENSE" "$pkg/usr/share/doc/$launcher_package/copyright"
  install -m 0755 "$packaging/vm-launcher/postinst" "$packaging/vm-launcher/postrm" "$pkg/DEBIAN/"
  echo /etc/apparmor.d/f10-vm-launch >"$pkg/DEBIAN/conffiles"
  sed -e "s/@VERSION@/$debver/" -e "s/@INSTALLED_SIZE@/$(du -sk --apparent-size "$pkg/usr" "$pkg/etc" |
    awk '{ s += $1 } END { print s }')/" "$packaging/vm-launcher/control" >"$pkg/DEBIAN/control"
  (cd "$pkg" && find usr etc -type f -exec md5sum {} + | sort -k2) >"$pkg/DEBIAN/md5sums"
  chmod 0644 "$pkg/DEBIAN/control" "$pkg/DEBIAN/conffiles" "$pkg/DEBIAN/md5sums"
  mkdir -p "$out_dir"
  deb="$out_dir/${launcher_package}_${debver}_amd64.deb"
  # The commit's time, so building a release again gives the same bytes.
  SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)}" \
    dpkg-deb --root-owner-group -Zxz --build "$pkg" "$deb" >/dev/null
  log "Built $deb"
}

# The server archive as root-owned files at the path the gateway's AppArmor profile names: the
# gateway refuses to run there unless root owns the directory and both binaries (design §9.4).
cmd_build_server() {
  local version="$1" archive="$2" out_dir="$3" signed="${4:-}" debver pkg lib deb file
  [[ -f "$archive" ]] || die "$archive is missing"
  debver="$(deb_version "$version")"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  pkg="$work/pkg"
  lib="$pkg/usr/lib/$server_package"
  install -d -m 0755 "$pkg/DEBIAN" "$lib" "$pkg/usr/bin" "$pkg/etc/apparmor.d" \
    "$pkg/usr/share/doc/$server_package"
  tar -xzf "$archive" -C "$lib" --strip-components=1 --no-same-owner --no-same-permissions
  for file in t3 f10-gateway; do
    [[ -f "$lib/$file" ]] || die "$archive has no $file"
  done
  if [[ -n "$signed" ]]; then
    cp "$signed/gateway-release.json" "$signed/gateway-release.json.sig" "$lib/"
    "$root/scripts/f10-gateway-release.sh" check "$lib/f10-gateway" "$lib" "$version" HEAD
  fi
  chmod -R u+rwX,go+rX,go-w "$lib"
  chmod 0755 "$lib/t3" "$lib/f10-gateway"
  # The gateway finds the package by the running t3's real path (gatewayEntry.ts runningFromDeb).
  ln -s "../lib/$server_package/t3" "$pkg/usr/bin/f10"
  install -m 0644 "$packaging/server/f10-gateway" "$pkg/etc/apparmor.d/f10-gateway"
  install -m 0644 "$root/LICENSE" "$pkg/usr/share/doc/$server_package/copyright"
  install -m 0755 "$packaging/server/postinst" "$packaging/server/postrm" "$pkg/DEBIAN/"
  echo /etc/apparmor.d/f10-gateway >"$pkg/DEBIAN/conffiles"
  sed -e "s/@VERSION@/$debver/" -e "s/@INSTALLED_SIZE@/$(du -sk --apparent-size "$pkg/usr" "$pkg/etc" |
    awk '{ s += $1 } END { print s }')/" "$packaging/server/control" >"$pkg/DEBIAN/control"
  (cd "$pkg" && find usr etc -type f -exec md5sum {} + | sort -k2) >"$pkg/DEBIAN/md5sums"
  chmod 0644 "$pkg/DEBIAN/control" "$pkg/DEBIAN/conffiles" "$pkg/DEBIAN/md5sums"
  # Whatever the builder's umask: dpkg keeps these modes.
  find "$pkg" -type d -exec chmod 0755 {} +
  mkdir -p "$out_dir"
  deb="$out_dir/${server_package}_${debver}_amd64.deb"
  SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)}" \
    dpkg-deb --root-owner-group -Zxz --build "$pkg" "$deb" >/dev/null
  log "Built $deb"
}

# Before a server .deb goes out: its gateway is the signed one.
check_server() {
  local deb="$1" version="$2" dir
  dir="$(mktemp -d)"
  dpkg-deb --fsys-tarfile "$deb" |
    tar -x -C "$dir" --wildcards --no-wildcards-match-slash "./usr/lib/$server_package/*gateway*"
  "$root/scripts/f10-gateway-release.sh" check "$dir/usr/lib/$server_package/f10-gateway" \
    "$dir/usr/lib/$server_package" "$version" || { rm -rf "$dir"; exit 1; }
  rm -rf "$dir"
}

# The stable build is staged next to its release. scripts/f10-release.sh promote moves it to
# apt/pending/v<version>/, where it waits until `publish-pending` gets it out.
cmd_stage() {
  local dir="$1" version="$2" debver deb
  local -a debs
  debver="$(deb_version "$version")"
  debs=("$dir/${launcher_package}_${debver}_amd64.deb" "$dir/${server_package}_${debver}_amd64.deb")
  for deb in "${debs[@]}"; do
    [[ -f "$deb" ]] || die "$deb is missing"
  done
  check_server "$dir/${server_package}_${debver}_amd64.deb" "$version"
  use_feed
  for deb in "${debs[@]}"; do
    rclone copyto "$deb" "$feed/staging/v$version/apt/$(basename "$deb")"
  done
  log "Staged the .debs of $version"
}

# Checks the private key against the committed public key, so a wrong secret never signs a
# repository every host would then reject.
import_key() {
  local committed signing
  has_public_key ||
    die "$public_key is still the placeholder, so nothing is published. See docs/operations/06_f10-release.md#apt-signing-key."
  [[ -n "${F10_APT_GPG_PRIVATE_KEY:-}" ]] ||
    die "F10_APT_GPG_PRIVATE_KEY is not set in the f10-release environment, so the apt repository is not published. The rest of the release is unaffected. See docs/operations/06_f10-release.md#apt-signing-key."
  export GNUPGHOME="$work/gnupg"
  mkdir -m 700 "$GNUPGHOME"
  committed="$(gpg --batch --quiet --with-colons --import-options show-only --import "$public_key" |
    awk -F: '$1 == "fpr" { print $10; exit }')"
  gpg --batch --quiet --import <<<"$F10_APT_GPG_PRIVATE_KEY"
  signing="$(gpg --batch --list-secret-keys --with-colons | awk -F: '$1 == "fpr" { print $10; exit }')"
  [[ -n "$signing" ]] || die "F10_APT_GPG_PRIVATE_KEY holds no secret key"
  [[ "$signing" == "$committed" ]] ||
    die "F10_APT_GPG_PRIVATE_KEY is key $signing, but $public_key is $committed"
  printf '%s' "$signing"
}

field() { dpkg-deb --field "$2" "$1"; }

# The suite's published version, empty when there is none: the server's, or before it existed the
# app's.
published_version() {
  curl -fsS -H "$fresh" "$site_url/apt/dists/$1/main/binary-amd64/Packages" 2>/dev/null |
    awk -v s="$server_package" '$1 == "Package:" { cur = $2 } $1 == "Version:" && (cur == s || cur == "f10code") { print $2; exit }' ||
    true
}

# Each suite lists one release: its server .deb and its launcher. Files go to pool/<sha256>/,
# immutable; the indexes also to by-hash/ so a client reading the old Release while the
# new one goes up still finds the files it names, then Release and its signatures last.
cmd_publish() {
  local dir="$1" version="$2" suite="$3" debver keyid deb want name published file
  local -a debs=()
  check_suite "$suite"
  debver="$(deb_version "$version")"
  command -v apt-ftparchive >/dev/null || die "apt-ftparchive is missing; install apt-utils"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  keyid="$(import_key)"
  export GNUPGHOME="$work/gnupg"

  shopt -s nullglob
  for deb in "$dir"/*.deb; do
    name="$(field Package "$deb")"
    [[ "$name" == "$server_package" || "$name" == "$launcher_package" ]] || continue
    [[ "$(field Version "$deb")" == "$debver" ]] || die "$deb is version $(field Version "$deb"), not $debver"
    # A stable build staged before arm64 was dropped still holds an arm64 server.
    [[ "$(field Architecture "$deb")" == amd64 ]] || continue
    if [[ "$name" == "$server_package" ]]; then check_server "$deb" "$version"; fi
    debs+=("$deb")
  done
  shopt -u nullglob
  for want in "$server_package:amd64" "$launcher_package:amd64"; do
    for deb in "${debs[@]}"; do
      [[ "$(field Package "$deb"):$(field Architecture "$deb")" == "$want" ]] && continue 2
    done
    die "$dir has no $want .deb of $debver"
  done

  use_feed
  if is_r2; then
    published="$(published_version "$suite")"
    if [[ -n "$published" ]] && dpkg --compare-versions "$debver" lt "$published"; then
      die "suite $suite already lists $published, newer than $debver"
    fi
  fi
  log "Publishing $debver to suite $suite"

  local repo="$work/repo" dists="$work/repo/dists/$suite"
  # Content-addressed like deps/: a rebuilt release keeps its version but not its bytes, and a
  # cached old file under the same name would fail its checksum.
  for deb in "${debs[@]}"; do
    file="$repo/pool/$(sha256sum "$deb" | cut -d' ' -f1)"
    mkdir -p "$file"
    cp "$deb" "$file/$(field Package "$deb")_${debver}_$(field Architecture "$deb").deb"
  done
  mkdir -p "$dists/main/binary-amd64"
  (cd "$repo" && apt-ftparchive --arch amd64 packages pool) >"$dists/main/binary-amd64/Packages"
  gzip -9n -k "$dists/main/binary-amd64/Packages"
  for file in Packages Packages.gz; do
    mkdir -p "$dists/main/binary-amd64/by-hash/SHA256"
    cp "$dists/main/binary-amd64/$file" \
      "$dists/main/binary-amd64/by-hash/SHA256/$(sha256sum "$dists/main/binary-amd64/$file" | cut -d' ' -f1)"
  done
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="F10 Code" \
    -o APT::FTPArchive::Release::Label="F10 Code" \
    -o APT::FTPArchive::Release::Suite="$suite" \
    -o APT::FTPArchive::Release::Codename="$suite" \
    -o APT::FTPArchive::Release::Architectures="amd64" \
    -o APT::FTPArchive::Release::Components="main" \
    -o APT::FTPArchive::Release::Description="F10 Code $suite" \
    -o APT::FTPArchive::Release::Acquire-By-Hash=yes \
    -o APT::FTPArchive::Release::MD5=false \
    -o APT::FTPArchive::Release::SHA1=false \
    -o APT::FTPArchive::Release::SHA512=false \
    release "$dists" >"$work/Release"
  mv "$work/Release" "$dists/Release"
  gpg --batch --yes --local-user "$keyid" --digest-algo SHA512 --clearsign -o "$dists/InRelease" "$dists/Release"
  gpg --batch --yes --local-user "$keyid" --digest-algo SHA512 --armor --detach-sign -o "$dists/Release.gpg" "$dists/Release"
  gpg --batch --export "$keyid" >"$repo/f10code-archive-keyring.gpg"

  local dest="$feed/apt"
  rclone copy --ignore-existing --header-upload "$immutable" "$repo/pool" "$dest/pool"
  rclone copy --ignore-existing --header-upload "$immutable" "$dists/main/binary-amd64/by-hash" \
    "$dest/dists/$suite/main/binary-amd64/by-hash"
  for file in Packages Packages.gz; do
    rclone copyto --header-upload "$fresh" "$dists/main/binary-amd64/$file" "$dest/dists/$suite/main/binary-amd64/$file"
  done
  for file in Release Release.gpg InRelease; do
    rclone copyto --header-upload "$fresh" "$dists/$file" "$dest/dists/$suite/$file"
  done
  rclone copyto --header-upload "$fresh" "$repo/f10code-archive-keyring.gpg" "$dest/f10code-archive-keyring.gpg"
  if is_r2; then
    curl -fsS -H "$fresh" "$site_url/apt/dists/$suite/InRelease" | cmp -s - "$dists/InRelease" ||
      die "$site_url/apt/dists/$suite/InRelease is not the one just uploaded"
  fi
  log "Published $debver to suite $suite"
}

# Builds wait in the bucket until a publish succeeds, so a failed one (no signing key yet, say)
# runs again with the next promotion run. Only the newest matters: the suite lists one release.
cmd_publish_pending() {
  local listing version v
  local -a versions
  use_feed
  rclone lsf --max-depth 1 "$feed/" >/dev/null || die "cannot list $feed"
  # The feed answers, so an error here is a pending/ that was never made.
  listing="$(rclone lsf --dirs-only "$feed/apt/pending/" 2>/dev/null)" || listing=""
  mapfile -t versions < <(sed -n 's#^v\(.*\)/$#\1#p' <<<"$listing" | sort -V)
  if ((${#versions[@]} == 0)); then
    log "No apt release is waiting to be published"
    return
  fi
  version="${versions[-1]}"
  pending_dir="$(mktemp -d)"
  trap 'rm -rf "$pending_dir"' EXIT
  rclone copy "$feed/apt/pending/v$version/" "$pending_dir"
  # A subshell, for cmd_publish's own cleanup trap.
  (cmd_publish "$pending_dir" "$version" stable)
  for v in "${versions[@]}"; do
    rclone purge "$feed/apt/pending/v$v"
  done
}

case "${1:-}" in
  build-launcher) (($# == 3)) || { usage >&2; exit 2; }; cmd_build_launcher "$2" "$3" ;;
  build-server) (($# == 4 || $# == 5)) || { usage >&2; exit 2; }; cmd_build_server "${@:2}" ;;
  stage) (($# == 3)) || { usage >&2; exit 2; }; cmd_stage "$2" "$3" ;;
  publish) (($# == 4)) || { usage >&2; exit 2; }; cmd_publish "$2" "$3" "$4" ;;
  publish-pending) (($# == 1)) || { usage >&2; exit 2; }; cmd_publish_pending ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
