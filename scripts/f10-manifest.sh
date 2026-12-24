#!/usr/bin/env bash
# Fetches the manifests CI published for this checkout's host files and VM root filesystem, and
# answers only ones that the workflow building them on main attested. Releases take the hashes of the
# binaries they ship and download from them, and whoever can write the bucket could replace one.
# Everything that reads them goes through here: the release's jobs, those workflows' own "already
# published" checks and scripts/lib/vm-host-files.ts.
# Runbook: docs/operations/06_f10-release.md#checking-the-manifest.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/f10-manifest.sh <command>

  fetch <file>          Write the host files' manifest to file. Exits 3 when none is published yet,
                        and 1 when there is one that can't be shown to be CI's: such a one is never
                        used, nor built over
  fetch-rootfs <dir>    The same for the VM root filesystem's, as x64.json and arm64.json in dir.
                        Exits 3 when either isn't published
  check                 The host files' manifest, as a workflow step's outputs hash, url, published
                        and nix (whether the job needs Nix)
  check-rootfs <arch>   The same for one architecture's root filesystem, without nix

Needs gh, signed in or with GH_TOKEN, which may read GITHUB_REPOSITORY's attestations. The rootfs
commands need the workspace's dependencies installed too.
USAGE
}

die() { printf '::error::%s\n' "$*" >&2; exit 1; }

repo="${GITHUB_REPOSITORY:-CodeWitchBella/f10code}"
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
cd "$(dirname "$0")/.."

# What fetch looks for: this checkout's hash, where its manifest is, the workflow that attests it and
# the field that names the hash.
use_host() {
  # The hash nixInputsHash (scripts/lib/vm-host-files.ts) computes, with nothing installed.
  hash="$(git ls-files -z nix | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)"
  url="$site_url/vm/host/$hash" workflow=f10-vm-host.yml field=nixHash
}
use_rootfs() {
  [[ "$1" == x64 || "$1" == arm64 ]] || die "$1 is neither x64 nor arm64"
  hash="$(node scripts/f10-vm-rootfs.ts hash --arch "$1")"
  [[ "$hash" =~ ^[0-9a-f]{64}$ ]] || die "no hash for the $1 root filesystem (got '$hash')"
  url="$site_url/vm/rootfs/$hash" workflow=f10-vm-rootfs.yml field=inputsHash
}

attested() {
  local try
  # An attestation made seconds ago may not be readable yet.
  for try in 1 2 3; do
    ((try == 1)) || sleep "${F10_ATTESTATION_RETRY_SECONDS:-5}"
    gh attestation verify "$1" --repo "$repo" --deny-self-hosted-runners \
      --cert-identity "https://github.com/$repo/.github/workflows/$workflow@refs/heads/main" >&2 && return
  done
  return 1
}

# Writes the manifest to $1 only once it checked out.
fetch() {
  local out="$1" status named
  status="$(curl -sS --retry 3 --max-filesize 1048576 -H 'Cache-Control: no-cache' -o "$work/manifest.json" \
    -w '%{http_code}' "$url/manifest.json")" || die "$url/manifest.json could not be fetched"
  case "$status" in
    200) ;;
    404) return 3 ;;
    *) die "$url/manifest.json answered HTTP $status" ;;
  esac
  attested "$work/manifest.json" ||
    die "$url/manifest.json can't be shown to be the one $workflow on main published, so it isn't used: docs/operations/06_f10-release.md#a-manifest-without-an-attestation"
  # An attested manifest of another build, put here, passes the check above.
  named="$(jq -r ".$field" "$work/manifest.json")"
  [[ "$named" == "$hash" ]] || die "$url/manifest.json is of $named, not of this checkout's $hash"
  mv "$work/manifest.json" "$out"
}

fetch_to() {
  local code=0
  fetch "$1" || code=$?
  ((code == 0)) || echo "$url/manifest.json is not published" >&2
  return "$code"
}

# Sets published, and writes what every check outputs.
check() {
  local code=0
  published=true
  fetch "$work/checked.json" || code=$?
  case "$code" in
    0) echo "::notice::$url is already published" ;;
    3) published=false ;;
    *) die "$url/manifest.json could not be checked" ;;
  esac
  printf 'hash=%s\nurl=%s\npublished=%s\n' "$hash" "$url" "$published" >>"${GITHUB_OUTPUT:-/dev/stdout}"
}

expect() { (($1 == $2)) || { usage >&2; exit 2; }; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
case "${1:-}" in
  fetch)
    expect $# 2
    use_host
    fetch_to "$2"
    ;;
  fetch-rootfs)
    expect $# 2
    mkdir -p "$2"
    for arch in x64 arm64; do
      use_rootfs "$arch"
      fetch_to "$2/$arch.json"
    done
    ;;
  check)
    expect $# 1
    use_host
    check
    nix=true
    if [[ "$published" == true ]]; then nix=false; fi
    printf 'nix=%s\n' "$nix" >>"${GITHUB_OUTPUT:-/dev/stdout}"
    ;;
  check-rootfs)
    expect $# 2
    use_rootfs "$2"
    check
    ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
