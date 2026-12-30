#!/usr/bin/env bash
# F10 Code's apt repository: builds the VM launcher's, the server's and the signing key's .debs, and
# publishes them to the signed repository dl.f10code.app/apt serves. The desktop app is Flatpak only;
# the repository has no app .deb since phase 6 (a host that installed one keeps its last version). CI runs this from
# .github/workflows/f10-release.yml and f10-promote.yml.
# Runbook: docs/operations/06_f10-release.md#apt-repository.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/f10-apt.sh <command>

  build-launcher <version> <amd64|arm64> <out-dir>
                                Build f10code-vm-launcher_<version>_<arch>.deb from the pinned
                                launcher, downloaded from dl.f10code.app/deps/ or, on a host of that
                                architecture, built with Nix
  build-server <version> <amd64|arm64> <server-archive.tar.gz> <out-dir>
               [signed-dir]
                                Build f10code-server_<version>_<arch>.deb from the Linux server
                                archive (t3 and f10-gateway in /usr/lib/f10code-server, the
                                gateway's AppArmor profile), with the signed
                                description of its gateway in signed-dir, which stage and publish
                                insist on once release-keys.txt lists a key
  build-keyring <version> <out-dir>
                                Build f10code-archive-keyring_<version>_all.deb, which keeps the
                                signing key in a host's apt source current
  stage <dir> <version>         Put a build's .debs (server and launcher, for amd64 and
                                arm64, and the keyring) beside its staged
                                release, for promotion to pick up
  publish <dir> <version> <nightly|stable>
                                Make suite nightly or stable list the server's and the launcher's
                                .debs in dir, signed: amd64's, and arm64's when both are there,
                                with the keyring's;
                                and the apt source hosts download to follow the suite
  publish-pending               Publish the newest promoted build waiting in apt/pending/ to suite
                                stable, then drop it and any older waiting builds

F10_FEED is the site root (default r2:f10code-dl), as for scripts/f10-release.sh, with the same
F10_R2_* keys. build-launcher finds the sha256s of the launcher and its notices in F10_PIN_REFERENCES, or else in what
`node scripts/f10-vm-host.ts list` prints. publish needs F10_APT_GPG_PRIVATE_KEY, the repository's
ASCII-armored private key without a passphrase, whose public key must be in
packaging/apt/f10code-archive-keyring.asc. Publishing to R2 checks what F10_SITE_URL (default
https://dl.f10code.app) serves.
EOF
}

root="$(cd "$(dirname "$0")/.." && pwd)"
packaging="$root/packaging/apt"
public_key="$packaging/f10code-archive-keyring.asc"
feed="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code-dl}}"
feed="${feed%/}"
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
launcher_package=f10code-vm-launcher
server_package=f10code-server
keyring_package=f10code-archive-keyring
immutable="Cache-Control: public, max-age=31536000, immutable"
fresh="Cache-Control: no-cache"

# Global, for the EXIT traps that remove them.
work=""
pending_dir=""

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
is_r2() { [[ "$feed" == r2:* ]]; }

check_arch() { [[ "$1" == amd64 || "$1" == arm64 ]] || die "$1 is neither amd64 nor arm64"; }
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

# The name the launcher for $1 is published under.
launcher_file() { if [[ "$1" == arm64 ]]; then echo f10-vm-launch-arm64; else echo f10-vm-launch; fi; }

pin_sha256() {
  local name="$1" references="$2" sha
  sha="$(sed -n "s#^deps/\([0-9a-f]\{64\}\)/$name\$#\1#p" <<<"$references")"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "no sha256 pin for $name (got '$sha')"
  printf '%s' "$sha"
}

# The mirrored bytes of the host file $1, or the flake's build of them, for a host of architecture
# $4; either way checked against the pin.
fetch_pinned() {
  local name="$1" sha="$2" out="$3" arch="$4" host built
  if curl -fsSL --retry 3 -o "$out" "$site_url/deps/$sha/$name" &&
    sha256sum --quiet -c - <<<"$sha  $out" 2>/dev/null; then
    log "Downloaded $name from $site_url/deps/$sha/"
    return
  fi
  host="$(uname -m)"
  [[ "$arch" == "$(sed 's/x86_64/amd64/; s/aarch64/arm64/' <<<"$host")" ]] ||
    die "$site_url/deps/$sha/$name is not served, and this $host host can't build it"
  log "$site_url/deps/$sha/$name is not served; building it with Nix"
  command -v nix >/dev/null || die "nix is not installed, and $name is not mirrored yet"
  built="$(nix build "$root/nix#${name%-arm64}" --no-link --print-out-paths)"
  cp "$built" "$out"
  sha256sum --quiet -c - <<<"$sha  $out" ||
    die "nix build ./nix#${name%-arm64} is not the published $sha"
}

cmd_build_launcher() {
  local version="$1" arch="$2" out_dir="$3" debver references name pkg deb
  check_arch "$arch"
  debver="$(deb_version "$version")"
  references="${F10_PIN_REFERENCES:-$(cd "$root" && node scripts/f10-vm-host.ts list)}"
  name="$(launcher_file "$arch")"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  pkg="$work/pkg"
  install -d -m 0755 "$pkg/DEBIAN" "$pkg/usr/libexec/f10-vm" "$pkg/etc/apparmor.d" \
    "$pkg/usr/lib/udev/rules.d" "$pkg/usr/share/doc/$launcher_package"
  fetch_pinned "$name" "$(pin_sha256 "$name" "$references")" "$work/f10-vm-launch" "$arch"
  fetch_pinned f10-vm-notices "$(pin_sha256 f10-vm-notices "$references")" "$work/NOTICES.txt" amd64
  install -m 0755 "$work/f10-vm-launch" "$pkg/usr/libexec/f10-vm/f10-vm-launch"
  install -m 0644 "$packaging/vm-launcher/f10-vm-launch" "$pkg/etc/apparmor.d/f10-vm-launch"
  install -m 0644 "$packaging/vm-launcher/65-f10-vm-kvm.rules" "$pkg/usr/lib/udev/rules.d/65-f10-vm-kvm.rules"
  # Debian's place for every licence a package is under: ours, then those of what the launcher links.
  { cat "$root/LICENSE"; echo; cat "$work/NOTICES.txt"; } >"$pkg/usr/share/doc/$launcher_package/copyright"
  chmod 0644 "$pkg/usr/share/doc/$launcher_package/copyright"
  install -m 0755 "$packaging/vm-launcher/postinst" "$packaging/vm-launcher/postrm" "$pkg/DEBIAN/"
  echo /etc/apparmor.d/f10-vm-launch >"$pkg/DEBIAN/conffiles"
  sed -e "s/@VERSION@/$debver/" -e "s/@ARCH@/$arch/" -e "s/@INSTALLED_SIZE@/$(du -sk --apparent-size "$pkg/usr" "$pkg/etc" |
    awk '{ s += $1 } END { print s }')/" "$packaging/vm-launcher/control" >"$pkg/DEBIAN/control"
  (cd "$pkg" && find usr etc -type f -exec md5sum {} + | sort -k2) >"$pkg/DEBIAN/md5sums"
  chmod 0644 "$pkg/DEBIAN/control" "$pkg/DEBIAN/conffiles" "$pkg/DEBIAN/md5sums"
  mkdir -p "$out_dir"
  deb="$out_dir/${launcher_package}_${debver}_$arch.deb"
  # The commit's time, so building a release again gives the same bytes.
  SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)}" \
    dpkg-deb --root-owner-group -Zxz --build "$pkg" "$deb" >/dev/null
  log "Built $deb"
}

# The server archive as root-owned files at the path the gateway's AppArmor profile names: the
# gateway refuses to run there unless root owns the directory and both binaries (design §9.4).
cmd_build_server() {
  local version="$1" arch="$2" archive="$3" out_dir="$4" signed="${5:-}" debver pkg lib deb file
  check_arch "$arch"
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
    "$root/scripts/f10-gateway-release.sh" check "$lib/f10-gateway" "$lib" "$version" "$arch" HEAD
  fi
  chmod -R u+rwX,go+rX,go-w "$lib"
  chmod 0755 "$lib/t3" "$lib/f10-gateway"
  # The gateway finds the package by the running t3's real path (gatewayEntry.ts runningFromDeb).
  ln -s "../lib/$server_package/t3" "$pkg/usr/bin/f10"
  install -m 0644 "$packaging/server/f10-gateway" "$pkg/etc/apparmor.d/f10-gateway"
  install -m 0644 "$root/LICENSE" "$pkg/usr/share/doc/$server_package/copyright"
  install -m 0755 "$packaging/server/postinst" "$packaging/server/postrm" "$pkg/DEBIAN/"
  echo /etc/apparmor.d/f10-gateway >"$pkg/DEBIAN/conffiles"
  sed -e "s/@VERSION@/$debver/" -e "s/@ARCH@/$arch/" -e "s/@INSTALLED_SIZE@/$(du -sk --apparent-size "$pkg/usr" "$pkg/etc" |
    awk '{ s += $1 } END { print s }')/" "$packaging/server/control" >"$pkg/DEBIAN/control"
  (cd "$pkg" && find usr etc -type f -exec md5sum {} + | sort -k2) >"$pkg/DEBIAN/md5sums"
  chmod 0644 "$pkg/DEBIAN/control" "$pkg/DEBIAN/conffiles" "$pkg/DEBIAN/md5sums"
  # Whatever the builder's umask: dpkg keeps these modes.
  find "$pkg" -type d -exec chmod 0755 {} +
  mkdir -p "$out_dir"
  deb="$out_dir/${server_package}_${debver}_$arch.deb"
  SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)}" \
    dpkg-deb --root-owner-group -Zxz --build "$pkg" "$deb" >/dev/null
  log "Built $deb"
}

cmd_build_keyring() {
  local version="$1" out_dir="$2" debver pkg deb
  has_public_key || die "$public_key is still the placeholder"
  debver="$(deb_version "$version")"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  pkg="$work/pkg"
  install -d -m 0755 "$pkg/DEBIAN" "$pkg/usr/share/keyrings" "$pkg/usr/share/doc/$keyring_package"
  install -m 0644 "$public_key" "$pkg/usr/share/keyrings/$keyring_package.asc"
  install -m 0644 "$root/LICENSE" "$pkg/usr/share/doc/$keyring_package/copyright"
  install -m 0755 "$packaging/keyring/postinst" "$pkg/DEBIAN/"
  sed -e "s/@VERSION@/$debver/" -e "s/@INSTALLED_SIZE@/$(du -sk --apparent-size "$pkg/usr" | cut -f1)/" \
    "$packaging/keyring/control" >"$pkg/DEBIAN/control"
  (cd "$pkg" && find usr -type f -exec md5sum {} + | sort -k2) >"$pkg/DEBIAN/md5sums"
  chmod 0644 "$pkg/DEBIAN/control" "$pkg/DEBIAN/md5sums"
  find "$pkg" -type d -exec chmod 0755 {} +
  mkdir -p "$out_dir"
  deb="$out_dir/${keyring_package}_${debver}_all.deb"
  SOURCE_DATE_EPOCH="${SOURCE_DATE_EPOCH:-$(git -C "$root" log -1 --format=%ct 2>/dev/null || date +%s)}" \
    dpkg-deb --root-owner-group -Zxz --build "$pkg" "$deb" >/dev/null
  log "Built $deb"
}

# Before a server .deb goes out: its gateway is the signed one.
check_server() {
  local deb="$1" version="$2" arch="$3" dir
  dir="$(mktemp -d)"
  dpkg-deb --fsys-tarfile "$deb" |
    tar -x -C "$dir" --wildcards --no-wildcards-match-slash "./usr/lib/$server_package/*gateway*"
  "$root/scripts/f10-gateway-release.sh" check "$dir/usr/lib/$server_package/f10-gateway" \
    "$dir/usr/lib/$server_package" "$version" "$arch" || { rm -rf "$dir"; exit 1; }
  rm -rf "$dir"
}

# A build is staged next to its release. scripts/f10-release.sh promote moves it to
# apt/pending/v<version>/, where it waits until `publish-pending` gets it out.
cmd_stage() {
  local dir="$1" version="$2" debver deb arch
  local -a debs=()
  debver="$(deb_version "$version")"
  debs=("$dir/${keyring_package}_${debver}_all.deb")
  for arch in amd64 arm64; do
    debs+=("$dir/${launcher_package}_${debver}_$arch.deb" "$dir/${server_package}_${debver}_$arch.deb")
  done
  for deb in "${debs[@]}"; do
    [[ -f "$deb" ]] || die "$deb is missing"
  done
  for arch in amd64 arm64; do
    check_server "$dir/${server_package}_${debver}_$arch.deb" "$version" "$arch"
  done
  use_feed
  # All of dir, as f10-staged.sh listed it.
  rclone sync "$dir" "$feed/staging/v$version/apt"
  log "Staged the .debs of $version"
}

# Checks the private key against the committed public keys (two while one replaces the other), so a
# wrong secret never signs a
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
    awk -F: '$1 == "pub" { pub = 1 } $1 == "fpr" && pub { print $10; pub = 0 }')"
  gpg --batch --quiet --import <<<"$F10_APT_GPG_PRIVATE_KEY"
  signing="$(gpg --batch --list-secret-keys --with-colons | awk -F: '$1 == "fpr" { print $10; exit }')"
  [[ -n "$signing" ]] || die "F10_APT_GPG_PRIVATE_KEY holds no secret key"
  grep -qx "$signing" <<<"$committed" ||
    die "F10_APT_GPG_PRIVATE_KEY is key $signing, but $public_key has" $committed
  printf '%s' "$signing"
}

# The deb822 source of suite $1, with the armored key in it, so a host needs only this file.
source_file() {
  printf 'Types: deb\nURIs: %s/apt\nSuites: %s\nComponents: main\nSigned-By:\n' "$site_url" "$1"
  # A field's continuation lines start with a space, and an empty one is a dot.
  sed -e 's/^$/./' -e 's/^/ /' "$public_key"
}

field() { dpkg-deb --field "$2" "$1"; }

# The suite's published version, empty when there is none: the server's, or before it existed the
# app's.
published_version() {
  curl -fsS -H "$fresh" "$site_url/apt/dists/$1/main/binary-amd64/Packages" 2>/dev/null |
    awk -v s="$server_package" '$1 == "Package:" { cur = $2 } $1 == "Version:" && (cur == s || cur == "f10code") { print $2; exit }' ||
    true
}

# Each suite lists one release: its server and launcher .debs per architecture, and its keyring .deb.
# Files go to pool/<sha256>/, immutable; the indexes also to by-hash/ so a client reading the old Release while the
# new one goes up still finds the files it names, then Release and its signatures last.
cmd_publish() {
  local dir="$1" version="$2" suite="$3" debver keyid deb arch name published file
  local -a debs=() archs=(amd64)
  local -A found=()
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
    [[ "$name" == "$server_package" || "$name" == "$launcher_package" || "$name" == "$keyring_package" ]] || continue
    [[ "$(field Version "$deb")" == "$debver" ]] || die "$deb is version $(field Version "$deb"), not $debver"
    found["$name:$(field Architecture "$deb")"]="$deb"
  done
  shopt -u nullglob
  # A stable build staged before arm64 could run VMs has no arm64 launcher, and maybe a server that
  # must not be listed without one.
  [[ -n "${found[$launcher_package:arm64]:-}" ]] && archs+=(arm64)
  for arch in "${archs[@]}"; do
    for name in "$server_package" "$launcher_package"; do
      [[ -n "${found[$name:$arch]:-}" ]] || die "$dir has no $name:$arch .deb of $debver"
      debs+=("${found[$name:$arch]}")
    done
    check_server "${found[$server_package:$arch]}" "$version" "$arch"
  done
  # A stable build staged before the keyring package existed has none, nor a launcher needing it.
  if [[ -n "${found[$keyring_package:all]:-}" ]]; then
    debs+=("${found[$keyring_package:all]}")
  elif [[ "$(field Depends "${found[$launcher_package:amd64]}")" == *"$keyring_package"* ]]; then
    die "$dir has no $keyring_package .deb of $debver"
  fi

  use_feed
  if is_r2; then
    # Nightly had versions of its own, ~nightly.<date>.N, which sort above ~f10.N. N counts the same.
    published="$(published_version "$suite" | sed -E 's/~nightly\.[0-9]{8}\./~f10./')"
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
  for arch in "${archs[@]}"; do
    mkdir -p "$dists/main/binary-$arch/by-hash/SHA256"
    (cd "$repo" && apt-ftparchive --arch "$arch" packages pool) >"$dists/main/binary-$arch/Packages"
    gzip -9n -k "$dists/main/binary-$arch/Packages"
    for file in Packages Packages.gz; do
      cp "$dists/main/binary-$arch/$file" \
        "$dists/main/binary-$arch/by-hash/SHA256/$(sha256sum "$dists/main/binary-$arch/$file" | cut -d' ' -f1)"
    done
  done
  apt-ftparchive \
    -o APT::FTPArchive::Release::Origin="F10 Code" \
    -o APT::FTPArchive::Release::Label="F10 Code" \
    -o APT::FTPArchive::Release::Suite="$suite" \
    -o APT::FTPArchive::Release::Codename="$suite" \
    -o APT::FTPArchive::Release::Architectures="${archs[*]}" \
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
  gpg --batch --yes --dearmor <"$public_key" >"$repo/f10code-archive-keyring.gpg"
  source_file "$suite" >"$repo/$suite.sources"

  local dest="$feed/apt"
  rclone copy --ignore-existing --header-upload "$immutable" "$repo/pool" "$dest/pool"
  for arch in "${archs[@]}"; do
    rclone copy --ignore-existing --header-upload "$immutable" "$dists/main/binary-$arch/by-hash" \
      "$dest/dists/$suite/main/binary-$arch/by-hash"
    for file in Packages Packages.gz; do
      rclone copyto --header-upload "$fresh" "$dists/main/binary-$arch/$file" "$dest/dists/$suite/main/binary-$arch/$file"
    done
  done
  for file in Release Release.gpg InRelease; do
    rclone copyto --header-upload "$fresh" "$dists/$file" "$dest/dists/$suite/$file"
  done
  # The keyring is what sources written before <suite>.sources existed name.
  for file in "$suite.sources" f10code-archive-keyring.gpg; do
    rclone copyto --header-upload "$fresh" "$repo/$file" "$dest/$file"
  done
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
  if is_r2; then "$root/scripts/f10-staged.sh" check "$pending_dir" "$version" apt; fi
  # A subshell, for cmd_publish's own cleanup trap.
  (cmd_publish "$pending_dir" "$version" stable)
  for v in "${versions[@]}"; do
    rclone purge "$feed/apt/pending/v$v"
  done
}

case "${1:-}" in
  build-launcher) (($# == 4)) || { usage >&2; exit 2; }; cmd_build_launcher "$2" "$3" "$4" ;;
  build-server) (($# == 5 || $# == 6)) || { usage >&2; exit 2; }; cmd_build_server "${@:2}" ;;
  build-keyring) (($# == 3)) || { usage >&2; exit 2; }; cmd_build_keyring "$2" "$3" ;;
  stage) (($# == 3)) || { usage >&2; exit 2; }; cmd_stage "$2" "$3" ;;
  publish) (($# == 4)) || { usage >&2; exit 2; }; cmd_publish "$2" "$3" "$4" ;;
  publish-pending) (($# == 1)) || { usage >&2; exit 2; }; cmd_publish_pending ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
