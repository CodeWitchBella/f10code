#!/usr/bin/env bash
# Fetches the manifest CI published for this checkout's host files, and answers only one that
# f10-vm-host.yml on main attested. Releases take the hashes of the binaries they ship and download
# from it, and whoever can write the bucket could replace the manifest. Everything that reads it goes
# through here: the release's jobs, that workflow's own "already published" check and scripts/lib/vm-host-files.ts.
# Runbook: docs/operations/06_f10-release.md#host-files.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/f10-manifest.sh <command>

  fetch <file>   Write the manifest to file. Exits 3 when none is published yet, and 1 when there is
                 one that can't be shown to be CI's: such a one is never used, nor built over
  check          The same, as a workflow step's outputs hash, url, published and nix (whether the
                 job needs Nix)

Needs gh, signed in or with GH_TOKEN, which may read GITHUB_REPOSITORY's attestations.
USAGE
}

die() { printf '::error::%s\n' "$*" >&2; exit 1; }

repo="${GITHUB_REPOSITORY:-CodeWitchBella/f10code}"
site_url="${F10_SITE_URL:-https://dl.f10code.app}"
cd "$(dirname "$0")/.."

# The hash nixInputsHash (scripts/lib/vm-host-files.ts) computes, with nothing installed.
hash="$(git ls-files -z nix | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)"
url="$site_url/vm/host/$hash"

attested() {
  local try
  # An attestation made seconds ago may not be readable yet.
  for try in 1 2 3; do
    ((try == 1)) || sleep "${F10_ATTESTATION_RETRY_SECONDS:-5}"
    gh attestation verify "$1" --repo "$repo" --deny-self-hosted-runners \
      --cert-identity "https://github.com/$repo/.github/workflows/f10-vm-host.yml@refs/heads/main" >&2 && return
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
    die "$url/manifest.json can't be shown to be the one f10-vm-host.yml on main published, so it isn't used: docs/operations/06_f10-release.md#a-manifest-without-an-attestation"
  # An attested manifest of another nix/, put here, passes the check above.
  named="$(jq -r .nixHash "$work/manifest.json")"
  [[ "$named" == "$hash" ]] || die "$url/manifest.json is of nix/ $named, not of this checkout's $hash"
  mv "$work/manifest.json" "$out"
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
case "${1:-}" in
  fetch)
    (($# == 2)) || { usage >&2; exit 2; }
    fetch "$2" || { code=$?; echo "$url/manifest.json is not published" >&2; exit "$code"; }
    ;;
  check)
    (($# == 1)) || { usage >&2; exit 2; }
    published=true nix=false
    code=0
    fetch "$work/checked.json" || code=$?
    case "$code" in
      0) ;;
      3) published=false nix=true ;;
      *) die "$url/manifest.json could not be checked" ;;
    esac
    if [[ "$published" == true ]]; then echo "::notice::$url is already published"; fi
    printf 'hash=%s\nurl=%s\npublished=%s\nnix=%s\n' "$hash" "$url" "$published" "$nix" >>"${GITHUB_OUTPUT:-/dev/stdout}"
    ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
