#!/usr/bin/env bash
# Signs store paths and pushes them to the Nix cache: the R2 bucket f10-nix, read at
# https://nix.f10code.app. Never replaces anything there. Runbook: docs/operations/06_f10-release.md.
#   since <before>   what the store gained since `nix path-info --all | LC_ALL=C sort > <before>`,
#                    except what a cache signed: the build's own outputs and sources. CI's mode,
#                    run by .github/workflows/f10-vm-host.yml after the host files build.
#   build <flake…>   builds the installables and pushes their closures, for a machine whose store
#                    already holds earlier builds: pre-fills the cache from a faster one.
# Needs F10_NIX_CACHE_KEY_FILE (a key from `nix key generate-secret` whose public half the
# workflow trusts) and the RCLONE_CONFIG_NIX_* settings of an R2 remote named nix.
set -euo pipefail
export LC_ALL=C

usage() { echo "usage: scripts/f10-nix-cache-push.sh since <before> | build <installable>..." >&2; exit 2; }
[[ $# -ge 2 ]] || usage
mode="$1"; shift
: "${F10_NIX_CACHE_KEY_FILE:?}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

case "$mode" in
  since)
    [[ $# == 1 && -f "$1" ]] || usage
    nix path-info --all --json 2>/dev/null > "$work/info"
    sort "$1" > "$work/before" ;;
  build)
    outputs="$(nix build --no-link --print-out-paths --print-build-logs "$@")"
    # shellcheck disable=SC2086
    nix path-info --recursive --json $outputs 2>/dev/null > "$work/info"
    : > "$work/before" ;;
  *) usage ;;
esac

# Candidates: not in `before`, unsigned (a signed path came from a cache), under 1 GiB (the Android
# SDK is cheaper to build than to fetch back), not a .drv. A binary cache refuses a path whose
# references it lacks, and one whose references aren't candidates (a script that calls nixpkgs'
# bash) never gets there, so drop those, and what references them, until none are left. The JSON is
# keyed by path (a list of them before Nix 2.19), with or without /nix/store/.
jq -r --rawfile before "$work/before" '
  def full: "/nix/store/" + ltrimstr("/nix/store/");
  def closed: . as $c | with_entries(. as $e | select(($e.value.references // []) | map(full) | all(. == $e.key or $c[.] != null)));
  ($before | split("\n") | map({key: ., value: true}) | from_entries) as $old
  | (if type == "array" then map({key: .path, value: .}) | from_entries else . end)
  | with_entries(.key |= full)
  | with_entries(select(
      (.value.signatures // []) | length == 0)
      | select((.value.narSize // 0) < 1073741824)
      | select(($old[.key] == null) and (.key | endswith(".drv") | not)))
  | until((closed | length) == length; closed)
  | keys[]' "$work/info" > "$work/new"
echo "Pushing $(wc -l < "$work/new") store paths"
[[ -s "$work/new" ]] || exit 0
xargs -a "$work/new" nix copy --no-recursive \
  --to "file://$work/cache?compression=zstd&secret-key=$F10_NIX_CACHE_KEY_FILE"

# Each nar before the narinfo that names it.
immutable="Cache-Control: public, max-age=31536000, immutable"
rclone copy --ignore-existing --header-upload "$immutable" --exclude '*.narinfo' "$work/cache" nix:f10-nix
rclone copy --ignore-existing --header-upload "$immutable" --include '*.narinfo' "$work/cache" nix:f10-nix
