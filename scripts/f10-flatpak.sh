#!/usr/bin/env bash
# F10 Code's Flatpak: builds it from a release's unpacked desktop app and server archive, with the
# pinned f10-gateway, and publishes it to
# the signed OSTree repository dl.f10code.app/flatpak/repo/ serves. CI runs this from
# .github/workflows/f10-release.yml and f10-promote.yml.
# Runbook: docs/operations/06_f10-release.md#flatpak.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/f10-flatpak.sh <command>

  deps                          Install what the manifest builds with, and print the key its
                                built tools are cached under
  tools                         Build the manifest's from-source tools into .flatpak-builder/,
                                which CI caches; build does it itself when they're missing
  build <unpacked.tar> <server-archive> <out.tar> [<signed-dir> <version>]
                                Build the Flatpak of this architecture into an unsigned OSTree
                                repository, tarred, from the release's unpacked Linux app
                                (electron-builder's `dir` target, tarred) and server archive,
                                with the signed description of version's gateway in signed-dir,
                                which publish insists on once release-keys.txt lists a key
  smoke <repo.tar>              Install build's output and start its backend as the desktop
                                does (scripts/f10-flatpak-smoke.py): fails unless a stand-in
                                for Node under the Flatpak fence reaches the VM broker's socket
                                folder, /.flatpak-info and mktemp, can't bind, unlink or rename
                                there (any kernel) nor connect beside it (Landlock ABI 9+; the
                                log names the ABI), and Node gets past the fence and the gateway
                                hands out the window's link, again after Node is killed.
                                Then starts the pinned Chrome in it as the desktop does for a VM's
                                servers, on a session bus of its own
                                (scripts/f10-flatpak-browser-smoke.py): fails when zypak, Flatpak
                                or the runtime leave a page with less of a sandbox.
                                Runs in a scratch installation of its own, with the user
                                installation's runtime from deps; the app's ~/.var/app dir goes
                                to scratch too
  stage <dir> <version>         Put a build's tarred repositories (dir/*.tar) beside its
                                staged release, for promotion to pick up
  publish <dir> <version> <nightly|stable>
                                Commit the builds in dir (tarred repositories, or bundles staged
                                before them) to the repository's branch, signed, then name
                                version in the feed the installed app reads,
                                releases/flatpak-<nightly|latest>-linux[-arm64].yml. An
                                architecture without a build, or whose feed names a newer
                                version, keeps the one published before
  pending                       Print the newest promoted build waiting in flatpak/pending/;
                                exit 3 when none waits
  publish-pending               Publish that build to the stable branch, then drop it and any
                                older waiting builds

F10_FEED is the site root (default r2:f10code-dl), as for scripts/f10-release.sh, with the same
F10_R2_* keys. publish needs F10_FLATPAK_GPG_PRIVATE_KEY, the repository's ASCII-armored private
key without a passphrase, and reads the published repository from F10_SITE_URL (default
https://dl.f10code.app).

build bundles f10-gateway and the VM host binaries for this architecture, and the notices of
both, as the published manifest of nix/ names them (see scripts/f10-vm-host.ts): dl.f10code.app's
copies, or else nix/flake.nix's builds, checked against it. F10_PIN_REFERENCES holds
`node scripts/f10-vm-host.ts list`'s output; build runs that itself when it is unset.
EOF
}

root="$(cd "$(dirname "$0")/.." && pwd)"
app_id=app.f10code.F10Code
# The host VM broker runs these from the Flatpak's files, which the sandbox can't write.
vm_binaries=(f10-vm-launch firecracker bwrap)
vm_directory=libexec/f10-vm
# The desktop starts its backend through it from here (DesktopBackendConfiguration.ts).
gateway_directory=libexec/f10-gateway
feed="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code-dl}}"
feed="${feed%/}"
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
website_url=https://f10code.app
repo_url="$site_url/flatpak/repo/"
flathub=https://dl.flathub.org/repo/flathub.flatpakrepo
manifest="$root/packaging/flatpak/$app_id.yml"
# The first module built from the release rather than from source.
release_module=f10code
immutable="Cache-Control: public, max-age=31536000, immutable"
fresh="Cache-Control: no-cache"

# Global, for the EXIT traps that remove them.
work=""
pending_dir=""

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# The release's name for the architecture flatpak calls $1.
release_arch() {
  case "$1" in
    x86_64) printf x64 ;;
    aarch64) printf arm64 ;;
    *) die "no Flatpak is built for $1" ;;
  esac
}

# Every build is made on this branch; publish commits it to the track's.
build_branch=stable
check_branch() { [[ "$1" == nightly || "$1" == stable ]] || die "$1 is neither nightly nor stable"; }

use_feed() {
  if [[ "$feed" == r2:* ]]; then
    : "${F10_R2_ENDPOINT:?}" "${F10_R2_ACCESS_KEY_ID:?}" "${F10_R2_SECRET_ACCESS_KEY:?}"
    # rclone reads its remote from the environment, so keys never reach argv or a config file.
    export RCLONE_CONFIG_R2_TYPE=s3 RCLONE_CONFIG_R2_PROVIDER=Cloudflare RCLONE_CONFIG_R2_NO_CHECK_BUCKET=true \
      RCLONE_CONFIG_R2_ENDPOINT="$F10_R2_ENDPOINT" \
      RCLONE_CONFIG_R2_ACCESS_KEY_ID="$F10_R2_ACCESS_KEY_ID" \
      RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="$F10_R2_SECRET_ACCESS_KEY"
  fi
}

# Into the array named $2, so a missing build stops the script rather than a subshell. Builds
# staged before the tarred repositories are .flatpak bundles.
builds_in() {
  local -n into="$2"
  shopt -s nullglob
  into=("$1"/*.tar "$1"/*.flatpak)
  shopt -u nullglob
  ((${#into[@]} > 0)) || die "$1 has no Flatpak builds"
}

# Prints the sha256 of the host file `name`, from the references' deps/ keys.
pin_sha256() {
  local name="$1" references="$2" sha
  sha="$(sed -n "s#^deps/\([0-9a-f]\{64\}\)/$name\$#\1#p" <<<"$references")"
  [[ "$sha" =~ ^[0-9a-f]{64}$ ]] || die "no sha256 pin for $name (got '$sha')"
  printf '%s' "$sha"
}

# The mirrored bytes, or the flake's build of them when not mirrored yet; either way checked
# against the pin. The mirror is content-addressed, so other bytes there are an error, not a miss.
fetch_pinned() {
  local name="$1" sha="$2" out="$3" url="$site_url/deps/$2/$1" status built
  status="$(curl -sSL --retry 3 -o "$out" -w '%{http_code}' "$url")" ||
    die "could not download $url (network error); run the build again"
  case "$status" in
    200)
      sha256sum --quiet -c - <<<"$sha  $out" 2>/dev/null ||
        die "the mirror serves wrong bytes at $url: sha256 $(sha256sum "$out" | cut -d' ' -f1)"
      log "Downloaded $name from $site_url/deps/$sha/"
      return
      ;;
    404) ;;
    *) die "$url answered HTTP $status; run the build again" ;;
  esac
  log "$url is not served; building it with Nix"
  command -v nix >/dev/null || die "nix is not installed, and $name is not mirrored yet"
  built="$(nix build "path:$root/nix#$name" --no-link --print-out-paths)"
  cp "$built" "$out"
  sha256sum --quiet -c - <<<"$sha  $out" ||
    die "nix build ./nix#$name is not the published $sha"
}

# The Chrome that the desktop downloads for a VM's servers, as packages/host-files pins it.
fetch_chrome() {
  local out="$1" source="$root/packages/host-files/src/previewBrowser.ts" platform version sha
  case "$(uname -m)" in
    x86_64) platform=linux64 ;;
    aarch64) platform=linux-arm64 ;;
    *) die "there is no Chrome for $(uname -m)" ;;
  esac
  version="$(sed -n 's/^export const VERSION = "\([0-9.]*\)";$/\1/p' "$source")"
  sha="$(sed -n "/^  \"\?$platform\"\?: {\$/,/^  },\$/s/^    sha256: \"\([0-9a-f]\{64\}\)\",\$/\1/p" "$source")"
  [[ -n "$version" && "$sha" =~ ^[0-9a-f]{64}$ ]] || die "no Chrome pin for $platform in $source"
  curl -fsSL --retry 3 -o "$out" \
    "https://storage.googleapis.com/chrome-for-testing-public/$version/$platform/chrome-headless-shell-$platform.zip" ||
    die "could not download Chrome $version (network error); run the smoke again"
  sha256sum --quiet -c - <<<"$sha  $out" || die "Chrome $version for $platform has other bytes than its pin"
}

manifest_value() { sed -n "s/^$1: *//p" "$manifest" | tr -d '"'; }

# Without the related refs (locales, GL drivers) flatpak-builder's --install-deps-from adds: no
# module uses them, and they are half the download.
install_deps() {
  local runtime_version sdk platform base
  runtime_version="$(manifest_value runtime-version)"
  sdk="$(manifest_value sdk)//$runtime_version"
  platform="$(manifest_value runtime)//$runtime_version"
  base="$(manifest_value base)//$(manifest_value base-version)"
  flatpak remote-add --user --if-not-exists flathub "$flathub"
  flatpak install --user --noninteractive --or-update --no-related flathub "$sdk" "$platform" "$base" >&2
  # flatpak-builder rebuilds every module when the SDK or the base changes.
  {
    cat "$manifest"
    flatpak info --user --show-commit "$sdk"
    flatpak info --user --show-commit "$base"
  } | sha256sum | cut -d' ' -f1
}

# rofiles-fuse needs FUSE, which CI runners lack; it only guards against builds editing the base.
run_builder() { flatpak-builder --user --disable-rofiles-fuse --force-clean "$@"; }

# Stops before the release's files, which would make the cache gigabytes that no later build reuses.
cmd_tools() {
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  run_builder --stop-at="$release_module" "$work/build" "$manifest"
}

# The desktop entry electron-builder used to write into the .deb, for the app id.
desktop_entry() {
  cat <<EOF
[Desktop Entry]
Name=F10 Code
Comment=Desktop GUI for coding agents
Exec=f10code %U
Terminal=false
Type=Application
Icon=$app_id
StartupWMClass=$app_id
MimeType=x-scheme-handler/f10code;x-scheme-handler/f10code-dev;
Categories=Development;
EOF
}

cmd_build() {
  local unpacked="$1" archive="$2" out="$3" signed="${4:-}" version="${5:-}"
  local references name gateway arch suffix=""
  local -A pins=() installed=()
  [[ -f "$unpacked" ]] || die "$unpacked is missing"
  [[ -f "$archive" ]] || die "$archive is missing"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  cp "$manifest" "$root/packaging/flatpak/"{f10code.sh,f10-vm-browser.py} "$work/"
  cp "$unpacked" "$work/unpacked.tar"
  cp "$archive" "$work/server.tar.gz"
  desktop_entry >"$work/f10code.desktop"
  cp "$root/apps/desktop/resources/linux/app.f10code.desktop.metainfo.xml" "$work/metainfo.xml"
  cp "$root/assets/f10/icon.svg" "$work/icon.svg"
  arch="$(release_arch "$(uname -m)")"
  # The host files' names: x64's are bare.
  [[ "$arch" == x64 ]] || suffix="-$arch"
  references="${F10_PIN_REFERENCES:-$(cd "$root" && node scripts/f10-vm-host.ts list)}"
  gateway="f10-gateway$suffix"
  mkdir "$work/f10-gateway"
  pins[$gateway]="$(pin_sha256 "$gateway" "$references")"
  fetch_pinned "$gateway" "${pins[$gateway]}" "$work/f10-gateway/f10-gateway"
  installed[$gateway]="$gateway_directory/f10-gateway"
  pins[f10-gateway-notices]="$(pin_sha256 f10-gateway-notices "$references")"
  fetch_pinned f10-gateway-notices "${pins[f10-gateway-notices]}" "$work/f10-gateway/NOTICES.txt"
  installed[f10-gateway-notices]="$gateway_directory/NOTICES.txt"
  if [[ -n "$signed" ]]; then
    cp "$signed/gateway-release.json" "$signed/gateway-release.json.sig" "$work/f10-gateway/"
  fi
  mkdir "$work/f10-vm"
  for name in "${vm_binaries[@]}"; do
    pins[$name$suffix]="$(pin_sha256 "$name$suffix" "$references")"
    fetch_pinned "$name$suffix" "${pins[$name$suffix]}" "$work/f10-vm/$name"
    installed[$name$suffix]="$vm_directory/$name"
  done
  pins[f10-vm-notices]="$(pin_sha256 f10-vm-notices "$references")"
  fetch_pinned f10-vm-notices "${pins[f10-vm-notices]}" "$work/f10-vm/NOTICES.txt"
  installed[f10-vm-notices]="$vm_directory/NOTICES.txt"
  install_deps >/dev/null
  run_builder --default-branch="$build_branch" --repo="$work/repo" "$work/build" "$work/$app_id.yml"
  # The installed bytes, so nothing in the build (stripping, say) can change what runs.
  for name in "${!pins[@]}"; do
    sha256sum --quiet -c - <<<"${pins[$name]}  $work/build/files/${installed[$name]}" ||
      die "/app/${installed[$name]} is not the pinned ${pins[$name]}"
  done
  if [[ -n "$signed" ]]; then
    "$root/scripts/f10-gateway-release.sh" check "$work/build/files/$gateway_directory/f10-gateway" \
      "$work/build/files/$gateway_directory" "$version" "$arch" HEAD
  fi
  mkdir -p "$(dirname "$out")"
  # Not a bundle: build-bundle LZMA-compresses the whole app on one core, which took 8 minutes.
  # The repository's objects are compressed already.
  tar -cf "$out" -C "$work/repo" .
  log "Built $out"
}

# The only run of Node under the Flatpak fence before release: the archive smoke's server fence has
# no Landlock network rules, so a fixed-port bind that EACCESes here passes there.
# It runs in an installation of its own, so a developer's installs, remotes and overrides neither
# change what runs nor get touched; deleting $work removes all of it.
cmd_smoke() {
  local repo_tar="$1" runtime deployed run
  [[ -f "$repo_tar" ]] || die "$repo_tar is missing"
  runtime="runtime/$(manifest_value runtime)/$(uname -m)/$(manifest_value runtime-version)"
  deployed="${FLATPAK_USER_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/flatpak}/$runtime"
  [[ -d "$deployed/active/files" ]] || die "$deployed is missing; run deps first"
  deployed="$(realpath -e "$deployed")"
  # Not /tmp: the sandbox has its own.
  work="$(mktemp -d "${RUNNER_TEMP:-${XDG_CACHE_HOME:-$HOME/.cache}}/f10-flatpak-smoke.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  # flatpak's D-Bus proxy socket goes under it (+36 bytes), within the 108-byte socket path limit.
  local host_runtime="$work/rt"
  ((${#host_runtime} <= 70)) || die "$host_runtime is too long for flatpak's sockets; use a shorter RUNNER_TEMP"
  mkdir -m 700 "$host_runtime"
  export FLATPAK_USER_DIR="$work/flatpak" FLATPAK_SYSTEM_DIR="$work/flatpak-system" \
    FLATPAK_CONFIG_DIR="$work/flatpak-config"
  # The runtime deps installed, read in place: rm -rf removes the link, not what it points to.
  mkdir -p "$(dirname "$FLATPAK_USER_DIR/$runtime")"
  ln -s "$deployed" "$FLATPAK_USER_DIR/$runtime"
  # Makes the system installation's empty repository, as Flatpak's own package does.
  FLATPAK_USER_DIR="$FLATPAK_SYSTEM_DIR" flatpak remote-list --user >/dev/null
  mkdir "$work/repo"
  tar -xf "$repo_tar" -C "$work/repo"
  flatpak remote-add --user --no-gpg-verify f10-smoke "$work/repo"
  flatpak install --user --noninteractive --no-deps --no-related f10-smoke "$app_id//$build_branch"
  run="$work/run"
  mkdir -p "$run"/{host-home,home,xdg/config,xdg/data,xdg/cache,xdg/state}
  # No network: the smoke must not reach stun.f10code.app or ntfy. flatpak puts the app's
  # ~/.var/app dir under the host's $HOME and its runtime dir under XDG_RUNTIME_DIR, so both point
  # at scratch too, away from a running copy of the app. No session bus, as on CI: the
  # developer's own bus is not the smoke's to use.
  env -u DBUS_SESSION_BUS_ADDRESS HOME="$run/host-home" XDG_RUNTIME_DIR="$host_runtime" \
    flatpak run --user --unshare=network --filesystem="$work" \
    --env=HOME="$run/home" --env=XDG_CONFIG_HOME="$run/xdg/config" \
    --env=XDG_DATA_HOME="$run/xdg/data" --env=XDG_CACHE_HOME="$run/xdg/cache" \
    --env=XDG_STATE_HOME="$run/xdg/state" \
    --command=python3 "$app_id//$build_branch" -I - "$run" 120 <"$root/scripts/f10-flatpak-smoke.py"
  log "The Flatpak's backend started under its fence"
  local chrome="$work/chrome.zip" chrome_args
  fetch_chrome "$chrome"
  chrome_args="$(cd "$root" && node -e 'import("./packages/shared/src/headlessChromeArgs.ts").then((m) => console.log(JSON.stringify(m.vmBrowserArgs(1080))))')"
  mkdir "$run/browser-home"
  env -u DBUS_SESSION_BUS_ADDRESS HOME="$run/browser-home" XDG_RUNTIME_DIR="$host_runtime" \
    python3 -I "$root/scripts/f10-flatpak-browser-smoke.py" "$run/browser" "$app_id//$build_branch" \
    "$chrome" "$chrome_args"
  log "The Flatpak's browser for a VM's servers is sandboxed"
}

# A build is staged next to its release. scripts/f10-release.sh promote moves its builds to
# flatpak/pending/v<version>/, where they wait until `publish-pending` gets them out.
cmd_stage() {
  local dir="$1" version="$2"
  local -a builds
  builds_in "$dir" builds
  use_feed
  # All of dir, as f10-staged.sh listed it.
  rclone sync "$dir" "$feed/staging/v$version/flatpak"
  log "Staged the Flatpak of $version"
}

# Before a build goes out: its gateway is the signed one. Reads the build's branch $2 in the
# repository $1 without unpacking the app.
check_gateway() {
  local import="$1" ref="$2" version="$3" dir="$work/gateway" file listing arch
  arch="$(cut -d/ -f3 <<<"$ref")"
  arch="$(release_arch "$arch")"
  rm -rf "$dir"
  mkdir "$dir"
  listing="$(ostree --repo="$import" ls --nul-filenames-only "$ref" "/files/$gateway_directory" | tr '\0' '\n')"
  for file in f10-gateway gateway-release.json gateway-release.json.sig; do
    if grep -qxF "/files/$gateway_directory/$file" <<<"$listing"; then
      ostree --repo="$import" cat "$ref" "/files/$gateway_directory/$file" >"$dir/$file"
    fi
  done
  "$root/scripts/f10-gateway-release.sh" check "$dir/f10-gateway" "$dir" "$version" "$arch"
}

# The feed the installed Flatpak looks for updates in (apps/desktop/src/electron/FlatpakUpdater.ts).
flatpak_feed() {
  local branch="$1" arch="$2" track=latest suffix=""
  [[ "$branch" != nightly ]] || track=nightly
  [[ "$arch" == x64 ]] || suffix="-$arch"
  printf 'flatpak-%s-linux%s.yml' "$track" "$suffix"
}

# The version the feed file $1 names; nothing when there is no such file yet.
published_version() {
  local url="$site_url/releases/$1" answer version
  answer="$(curl -sS --retry 3 -w '\n%{http_code}' -H "$fresh" "$url")" || die "could not reach $url"
  case "${answer##*$'\n'}" in
    200)
      version="$(sed -n 's/^version: //p' <<<"$answer")"
      [[ -n "$version" ]] || die "$url names no version"
      printf '%s' "$version"
      ;;
    404) ;;
    *) die "$url answered HTTP ${answer##*$'\n'}" ;;
  esac
}

# Each publish commits to a copy of the published repository: the newest commit of every app
# branch, pulled from dl.f10code.app, so the new summary still lists the other branch and an
# architecture this publish has no build of. Of those
# commits it pulls only what the summary and appstream branches are made from: the app itself is
# about 1 GB, and the bucket has it already. Only objects the bucket lacks go up, all before the
# refs and summary that name them. No object is ever deleted, so older commits stay installable.
cmd_publish() {
  local dir="$1" version="$2" branch="$3" repo keyid build import ref target name yml published
  local -a builds refs feeds=()
  check_branch "$branch"
  [[ -n "${F10_FLATPAK_GPG_PRIVATE_KEY:-}" ]] ||
    die "F10_FLATPAK_GPG_PRIVATE_KEY is not set in the f10-release environment, so the Flatpak of $version is not published. The rest of the release is unaffected. See docs/operations/06_f10-release.md#flatpak-signing-key."
  builds_in "$dir" builds
  use_feed
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  repo="$work/repo"
  export GNUPGHOME="$work/gnupg"
  mkdir -m 700 "$GNUPGHOME"
  gpg --batch --quiet --import <<<"$F10_FLATPAK_GPG_PRIVATE_KEY"
  keyid="$(gpg --batch --list-secret-keys --with-colons | awk -F: '$1 == "fpr" { print $10; exit }')"
  [[ -n "$keyid" ]] || die "F10_FLATPAK_GPG_PRIVATE_KEY holds no secret key"
  gpg --batch --export "$keyid" >"$work/key.gpg"

  ostree --repo="$repo" init --mode=archive-z2
  local status listing
  status="$(curl -sS -o /dev/null -w '%{http_code}' -H "$fresh" "${repo_url}summary")" ||
    die "could not reach ${repo_url}summary"
  # Only a missing summary starts a new repository: one that dropped the other branch otherwise.
  if [[ "$status" == 2?? ]]; then
    # Verified against the signing key, summary included: a repository it didn't sign, or a
    # summary listing nothing, is not built on.
    ostree --repo="$repo" remote add --set=gpg-verify-summary=true --gpg-import="$work/key.gpg" \
      published "$repo_url"
    listing="$(ostree --repo="$repo" remote refs published)"
    mapfile -t refs < <(sed -n 's#^published:\(app/\)#\1#p' <<<"$listing")
    if ((${#refs[@]} > 0)); then
      log "Pulling ${refs[*]}"
      ostree --repo="$repo" pull --mirror --subpath=/metadata --subpath=/files/share/app-info \
        published "${refs[@]}"
    fi
    ostree --repo="$repo" remote delete published
  elif [[ "$status" == 404 ]]; then
    log "No repository is published yet; starting one"
  else
    die "${repo_url}summary answered HTTP $status"
  fi

  for build in "${builds[@]}"; do
    import="$work/import"
    rm -rf "$import"
    if [[ "$build" == *.tar ]]; then
      mkdir "$import"
      tar -xf "$build" -C "$import"
    else
      ostree --repo="$import" init --mode=archive-z2
      flatpak build-import-bundle --no-update-summary "$import" "$build"
    fi
    ref="$(ostree --repo="$import" refs | grep "^app/$app_id/")" || die "$build holds no $app_id"
    [[ "$ref" == "app/$app_id/"*"/$build_branch" ]] || die "$build is $ref, not branch $build_branch"
    target="${ref%/*}/$branch"
    yml="$(flatpak_feed "$branch" "$(release_arch "$(cut -d/ -f3 <<<"$ref")")")"
    published="$(published_version "$yml")"
    # An older run's job, run again.
    if [[ "$published" != "$version" && "$(printf '%s\n%s\n' "$version" "$published" | sort -V | tail -n1)" == "$published" ]]; then
      log "Leaving $target at $published, which is newer than $version"
      continue
    fi
    check_gateway "$import" "$ref" "$version"
    # A new commit on the published branch, so `flatpak remote-info --log` shows its history.
    flatpak build-commit-from --src-repo="$import" --src-ref="$ref" --gpg-sign="$keyid" --gpg-homedir="$GNUPGHOME" \
      --no-update-summary "$repo" "$target"
    log "Committed $target"
    feeds+=("$yml")
  done
  if ((${#feeds[@]} == 0)); then return; fi
  flatpak build-update-repo --gpg-sign="$keyid" --gpg-homedir="$GNUPGHOME" --title="F10 Code" \
    --homepage="$website_url" --default-branch=stable "$repo"

  local dest="$feed/flatpak/repo"
  rclone copy --ignore-existing --transfers 32 --header-upload "$immutable" "$repo/objects" "$dest/objects"
  if [[ -d "$repo/summaries" ]]; then
    rclone copy --ignore-existing --header-upload "$immutable" "$repo/summaries" "$dest/summaries"
  fi
  rclone sync --header-upload "$fresh" "$repo/refs/heads" "$dest/refs/heads"
  rclone copyto --header-upload "$fresh" "$repo/config" "$dest/config"
  for name in summary.idx.sig summary.idx summary.sig summary; do
    if [[ -f "$repo/$name" ]]; then rclone copyto --header-upload "$fresh" "$repo/$name" "$dest/$name"; fi
  done
  if [[ "$feed" == r2:* ]]; then
    curl -fsS -H "$fresh" "${repo_url}summary" | cmp -s - "$repo/summary" ||
      die "${repo_url}summary is not the summary just uploaded"
  fi

  {
    printf '[Flatpak Repo]\nTitle=F10 Code\nUrl=%s\nHomepage=%s\n' "$repo_url" "$website_url"
    printf 'Comment=F10 Code, a desktop GUI for coding agents\n'
    printf 'GPGKey=%s\n' "$(base64 -w0 "$work/key.gpg")"
  } >"$work/f10code.flatpakrepo"
  rclone copyto --header-upload "$fresh" "$work/f10code.flatpakrepo" "$feed/flatpak/f10code.flatpakrepo"
  # Last, so no app is offered a version the repository doesn't have yet.
  printf 'version: %s\nreleaseDate: %s\n' "$version" "$(date -u +%FT%TZ)" >"$work/feed.yml"
  for yml in "${feeds[@]}"; do
    rclone copyto --header-upload "$fresh" "$work/feed.yml" "$feed/releases/$yml"
  done
  log "Published the $branch Flatpak of $version"
}

# Builds wait in the bucket until a publish succeeds, so a failed one (no signing key yet, say)
# runs again with the next promotion run. Only the newest matters: it replaces the older on the branch.
pending_versions() {
  local listing
  use_feed
  rclone lsf --max-depth 1 "$feed/" >/dev/null || die "cannot list $feed"
  # The feed answers, so an error here is a pending/ that was never made.
  listing="$(rclone lsf --dirs-only "$feed/flatpak/pending/" 2>/dev/null)" || listing=""
  sed -n 's#^v\(.*\)/$#\1#p' <<<"$listing" | sort -V
}

cmd_pending() {
  local versions
  versions="$(pending_versions)"
  [[ -n "$versions" ]] || { log "No Flatpak is waiting to be published"; exit 3; }
  tail -n1 <<<"$versions"
}

cmd_publish_pending() {
  local listing version v
  local -a versions
  # pending_versions runs in a subshell, so its use_feed doesn't reach the copies below.
  use_feed
  listing="$(pending_versions)"
  mapfile -t versions < <(sed '/^$/d' <<<"$listing")
  if ((${#versions[@]} == 0)); then
    log "No Flatpak is waiting to be published"
    return
  fi
  version="${versions[-1]}"
  pending_dir="$(mktemp -d)"
  trap 'rm -rf "$pending_dir"' EXIT
  rclone copy "$feed/flatpak/pending/v$version/" "$pending_dir"
  if [[ "$feed" == r2:* ]]; then "$root/scripts/f10-staged.sh" check "$pending_dir" "$version" flatpak; fi
  # A subshell, for cmd_publish's own cleanup trap.
  (cmd_publish "$pending_dir" "$version" stable)
  for v in "${versions[@]}"; do
    rclone purge "$feed/flatpak/pending/v$v"
  done
}

case "${1:-}" in
  deps) (($# == 1)) || { usage >&2; exit 2; }; install_deps ;;
  tools) (($# == 1)) || { usage >&2; exit 2; }; cmd_tools ;;
  build) (($# == 4 || $# == 6)) || { usage >&2; exit 2; }; cmd_build "${@:2}" ;;
  smoke) (($# == 2)) || { usage >&2; exit 2; }; cmd_smoke "$2" ;;
  stage) (($# == 3)) || { usage >&2; exit 2; }; cmd_stage "$2" "$3" ;;
  publish) (($# == 4)) || { usage >&2; exit 2; }; cmd_publish "$2" "$3" "$4" ;;
  pending) (($# == 1)) || { usage >&2; exit 2; }; cmd_pending ;;
  publish-pending) (($# == 1)) || { usage >&2; exit 2; }; cmd_publish_pending ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
