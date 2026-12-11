#!/usr/bin/env bash
# F10 Code's Flatpak: builds a bundle from a release's .deb and server archive, and publishes it to
# the signed OSTree repository f10code.app/flatpak/repo/ serves. CI runs this from
# .github/workflows/f10-release.yml and f10-promote.yml.
# Runbook: docs/operations/06_f10-release.md#flatpak.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/f10-flatpak.sh <command>

  build <deb> <server-archive> <nightly|stable> <out.flatpak>
                                Build the Flatpak of this architecture into an unsigned bundle
  stage <dir> <version>         Put a stable build's unsigned bundles (dir/*.flatpak) beside its
                                staged release, for promotion to pick up
  publish <dir> <version> <nightly|stable>
                                Commit the unsigned bundles in dir to the repository's branch,
                                signed, and publish signed bundles in releases/v<version>/
  pending                       Print the newest promoted build waiting in flatpak/pending/;
                                exit 3 when none waits
  publish-pending               Publish that build to the stable branch, then drop it and any
                                older waiting builds

F10_FEED is the site root (default r2:f10code), as for scripts/f10-release.sh, with the same
F10_R2_* keys. publish needs F10_FLATPAK_GPG_PRIVATE_KEY, the repository's ASCII-armored private
key without a passphrase, and reads the published repository from F10_SITE_URL (default
https://f10code.app).
EOF
}

app_id=app.f10code.F10Code
feed="${F10_FEED:-r2:${F10_R2_BUCKET:-f10code}}"
feed="${feed%/}"
site_url="${F10_SITE_URL:-https://f10code.app}"
repo_url="$site_url/flatpak/repo/"
flathub=https://dl.flathub.org/repo/flathub.flatpakrepo
immutable="Cache-Control: public, max-age=31536000, immutable"
fresh="Cache-Control: no-cache"

# Global, for the EXIT traps that remove them.
work=""
pending_dir=""

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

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

# Into the array named $2, so a missing bundle stops the script rather than a subshell.
bundles_in() {
  local -n into="$2"
  shopt -s nullglob
  into=("$1"/*.flatpak)
  shopt -u nullglob
  ((${#into[@]} > 0)) || die "$1 has no .flatpak bundles"
}

cmd_build() {
  local deb="$1" archive="$2" branch="$3" out="$4"
  check_branch "$branch"
  [[ -f "$deb" ]] || die "$deb is missing"
  [[ -f "$archive" ]] || die "$archive is missing"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  cp "$(dirname "$0")/../packaging/flatpak/$app_id.yml" "$(dirname "$0")/../packaging/flatpak/f10code.sh" "$work/"
  cp "$deb" "$work/f10code.deb"
  cp "$archive" "$work/server.tar.gz"
  flatpak remote-add --user --if-not-exists flathub "$flathub"
  # rofiles-fuse needs FUSE, which CI runners lack; it only guards against builds editing the base.
  flatpak-builder --user --install-deps-from=flathub --disable-rofiles-fuse --force-clean \
    --default-branch="$branch" --repo="$work/repo" "$work/build" "$work/$app_id.yml"
  mkdir -p "$(dirname "$out")"
  flatpak build-bundle --runtime-repo="$flathub" "$work/repo" "$out" "$app_id" "$branch"
  log "Built $out"
}

# The stable build is staged next to its release. scripts/f10-release.sh promote moves its bundles to
# flatpak/pending/v<version>/, where they wait until `publish-pending` gets them out.
cmd_stage() {
  local dir="$1" version="$2" bundle
  local -a bundles
  bundles_in "$dir" bundles
  use_feed
  for bundle in "${bundles[@]}"; do
    rclone copyto "$bundle" "$feed/staging/v$version/flatpak/$(basename "$bundle")"
  done
  log "Staged the Flatpak of $version"
}

# Each publish commits to a copy of the published repository: the newest commit of every app
# branch, pulled from f10code.app, so the new summary still lists the other branch and
# architectures. Only objects the bucket lacks go up, all before the refs and summary that name
# them; nothing is ever deleted, so older commits stay installable.
cmd_publish() {
  local dir="$1" version="$2" branch="$3" repo keyid bundle import ref arch name
  local -a bundles refs committed=()
  check_branch "$branch"
  [[ -n "${F10_FLATPAK_GPG_PRIVATE_KEY:-}" ]] ||
    die "F10_FLATPAK_GPG_PRIVATE_KEY is not set in the f10-release environment, so the Flatpak of $version is not published. The rest of the release is unaffected. See docs/operations/06_f10-release.md#flatpak-signing-key."
  bundles_in "$dir" bundles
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
      ostree --repo="$repo" pull --mirror published "${refs[@]}"
    fi
    ostree --repo="$repo" remote delete published
  elif [[ "$status" == 404 ]]; then
    log "No repository is published yet; starting one"
  else
    die "${repo_url}summary answered HTTP $status"
  fi

  for bundle in "${bundles[@]}"; do
    import="$work/import"
    rm -rf "$import"
    ostree --repo="$import" init --mode=archive-z2
    flatpak build-import-bundle --no-update-summary "$import" "$bundle"
    ref="$(ostree --repo="$import" refs | grep "^app/$app_id/")" || die "$bundle holds no $app_id"
    [[ "$ref" == "app/$app_id/"*"/$branch" ]] || die "$bundle is $ref, not branch $branch"
    # A new commit on the published branch, so `flatpak remote-info --log` shows its history.
    flatpak build-commit-from --src-repo="$import" --gpg-sign="$keyid" --gpg-homedir="$GNUPGHOME" \
      --no-update-summary "$repo" "$ref"
    committed+=("$ref")
    log "Committed $ref"
  done
  flatpak build-update-repo --gpg-sign="$keyid" --gpg-homedir="$GNUPGHOME" --title="F10 Code" \
    --homepage="$site_url" --default-branch=stable "$repo"

  mkdir "$work/out"
  for ref in "${committed[@]}"; do
    arch="$(cut -d/ -f3 <<<"$ref")"
    name="F10-Code-$version-$arch.flatpak"
    # A bundle installed with this URL and key updates from the repository like a remote install.
    flatpak build-bundle --arch="$arch" --gpg-keys="$work/key.gpg" --repo-url="$repo_url" \
      --runtime-repo="$flathub" "$repo" "$work/out/$name" "$app_id" "$branch"
  done

  local dest="$feed/flatpak/repo"
  rclone copy --ignore-existing --transfers 32 --header-upload "$immutable" "$repo/objects" "$dest/objects"
  if [[ -d "$repo/summaries" ]]; then
    rclone copy --ignore-existing --header-upload "$immutable" "$repo/summaries" "$dest/summaries"
  fi
  rclone copy --header-upload "$fresh" "$repo/refs/heads" "$dest/refs/heads"
  rclone copyto --header-upload "$fresh" "$repo/config" "$dest/config"
  for name in summary.idx.sig summary.idx summary.sig summary; do
    if [[ -f "$repo/$name" ]]; then rclone copyto --header-upload "$fresh" "$repo/$name" "$dest/$name"; fi
  done
  if [[ "$feed" == r2:* ]]; then
    curl -fsS -H "$fresh" "${repo_url}summary" | cmp -s - "$repo/summary" ||
      die "${repo_url}summary is not the summary just uploaded"
  fi

  for bundle in "$work/out"/*.flatpak; do
    rclone copyto --header-upload "$immutable" "$bundle" "$feed/releases/v$version/$(basename "$bundle")"
    arch="$(basename "$bundle" .flatpak)"
    arch="${arch##*-}"
    # The newest bundle under a fixed name, like the AppImages.
    name="F10-Code-$arch.flatpak"
    if [[ "$branch" == nightly ]]; then name="F10-Code-Nightly-$arch.flatpak"; fi
    rclone copyto --header-upload "$fresh" "$bundle" "$feed/releases/$name"
  done
  {
    printf '[Flatpak Repo]\nTitle=F10 Code\nUrl=%s\nHomepage=%s\n' "$repo_url" "$site_url"
    printf 'Comment=F10 Code, a desktop GUI for coding agents\n'
    printf 'GPGKey=%s\n' "$(base64 -w0 "$work/key.gpg")"
  } >"$work/f10code.flatpakrepo"
  rclone copyto --header-upload "$fresh" "$work/f10code.flatpakrepo" "$feed/flatpak/f10code.flatpakrepo"
  log "Published the $branch Flatpak of $version"
}

# Bundles wait in the bucket until a publish succeeds, so a failed one (no signing key yet, say)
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
  # A subshell, for cmd_publish's own cleanup trap.
  (cmd_publish "$pending_dir" "$version" stable)
  for v in "${versions[@]}"; do
    rclone purge "$feed/flatpak/pending/v$v"
  done
}

case "${1:-}" in
  build) (($# == 5)) || { usage >&2; exit 2; }; cmd_build "$2" "$3" "$4" "$5" ;;
  stage) (($# == 3)) || { usage >&2; exit 2; }; cmd_stage "$2" "$3" ;;
  publish) (($# == 4)) || { usage >&2; exit 2; }; cmd_publish "$2" "$3" "$4" ;;
  pending) (($# == 1)) || { usage >&2; exit 2; }; cmd_pending ;;
  publish-pending) (($# == 1)) || { usage >&2; exit 2; }; cmd_publish_pending ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
