#!/usr/bin/env bash
# Checks at promotion that a staged build is still what f10-release.yml staged a week before: it
# waits in the bucket, and the promote job signs packages with keys the bucket's writers don't have.
# The staging run attests a list of the files with GitHub (actions/attest). Promotion writes the list
# again from the files it got back, so a changed, missing or added file, or another version's, gives
# a list nobody attested.
# Runbook: docs/operations/06_f10-release.md#staged-builds.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/f10-staged.sh <command>

  list <dir> <version> <release|flatpak|apt|web|mobile>
                                                   Print the list of every file in dir
  check <dir> <version> <release|flatpak|apt|web|mobile>
                                                   Fail unless f10-release.yml on GITHUB_REPOSITORY's
                                                   main attested that list (needs gh and GH_TOKEN)
USAGE
}

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

list() {
  local dir="$1" version="$2" part="$3" out
  [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+-f10\.[0-9]+$ ]] || die "$version is not a release version"
  [[ "$part" =~ ^(release|flatpak|apt|web|mobile)$ ]] || die "a staged build has no part $part"
  out="$(cd "$dir" && find . ! -type d -printf '%P\0' | LC_ALL=C sort -z | xargs -0r sha256sum --)"
  [[ -n "$out" ]] || die "$dir holds no files"
  sed "s#^\(\\\\\?[0-9a-f]\{64\}\)  #\1  v$version/$part/#" <<<"$out"
}

check() {
  local dir="$1" version="$2" part="$3" repo="${GITHUB_REPOSITORY:?}"
  file="$(mktemp)"
  # Not local: the trap runs after this function.
  trap 'rm -f "$file"' EXIT
  list "$dir" "$version" "$part" >"$file"
  gh attestation verify "$file" --repo "$repo" --deny-self-hosted-runners \
    --cert-identity "https://github.com/$repo/.github/workflows/f10-release.yml@refs/heads/main" >&2 || {
    cat "$file" >&2
    die "the $part files of $version, listed above, can't be shown to be those f10-release.yml staged (docs/operations/06_f10-release.md#staged-builds)"
  }
}

case "${1:-}" in
  list | check) (($# == 4)) || { usage >&2; exit 2; }; "$@" ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
