#!/usr/bin/env bash
# Signs store paths and pushes them to the Nix cache: the R2 bucket f10-nix, read at
# https://nix.f10code.app. Never replaces anything there. Runbook: docs/operations/06_f10-release.md.
#   since <before>   what the store gained since `nix path-info --all | LC_ALL=C sort > <before>`,
#                    except what a cache signed: the build's own outputs and sources. CI's mode,
#                    run by .github/workflows/f10-vm-host.yml after the host files build.
#   build [flake…]   builds the installables (by default what CI's host files build builds, at
#                    this checkout) and pushes their closures: pre-fills the cache from a faster
#                    machine whose store already holds them.
# Signs with F10_NIX_CACHE_KEY_FILE (a key from `nix key generate-secret` whose public half the
# workflow trusts; `build` defaults to ~/.config/f10/nix-cache-local.sec). Uploads with rclone to
# an R2 remote named nix: always in `since`, and in `build` when RCLONE_CONFIG_NIX_ENDPOINT is set.
# Otherwise `build` uploads with wrangler, signed in through the browser for this run only
# (account:read user:read workers:write) and logged out after.
set -euo pipefail
export LC_ALL=C

usage() { echo "usage: scripts/f10-nix-cache-push.sh since <before> | build [installable...]" >&2; exit 2; }
[[ $# -ge 1 ]] || usage
mode="$1"; shift
[[ "$mode" == build ]] && : "${F10_NIX_CACHE_KEY_FILE:=$HOME/.config/f10/nix-cache-local.sec}"
: "${F10_NIX_CACHE_KEY_FILE:?}"
[[ -f "$F10_NIX_CACHE_KEY_FILE" ]] || { echo "No signing key at $F10_NIX_CACHE_KEY_FILE" >&2; exit 1; }
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

case "$mode" in
  since)
    [[ $# == 1 && -f "$1" ]] || usage
    nix path-info --all --json 2>/dev/null > "$work/info"
    sort "$1" > "$work/before" ;;
  build)
    if [[ $# == 0 ]]; then
      list="$(node "$(dirname "$0")/f10-vm-host.ts" installables)"
      mapfile -t installables <<< "$list"
      set -- "${installables[@]}"
    fi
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
if [[ -n "${RCLONE_CONFIG_NIX_ENDPOINT:-}" || "$mode" == since ]]; then
  rclone copy --ignore-existing --header-upload "$immutable" --exclude '*.narinfo' "$work/cache" nix:f10-nix
  rclone copy --ignore-existing --header-upload "$immutable" --include '*.narinfo' "$work/cache" nix:f10-nix
  exit 0
fi

# A wrangler config of this run's own, so the user's wrangler session is neither used nor replaced.
export WRANGLER_HIDE_BANNER=true WRANGLER_SEND_METRICS=false
if command -v wrangler > /dev/null; then
  wrangler_bin="$(command -v wrangler)"
else
  wrangler_bin="$(nix build --no-link --print-out-paths nixpkgs#wrangler)/bin/wrangler"
fi
wrangler() { XDG_CONFIG_HOME="$work/xdg" "$wrangler_bin" "$@"; }
wrangler login --scopes account:read user:read workers:write
trap 'wrangler logout > /dev/null || echo "wrangler logout failed: revoke Wrangler in the Cloudflare dashboard" >&2; rm -rf "$work"' EXIT
cd "$work/cache"
{ find . -type f ! -name '*.narinfo'; find . -type f -name '*.narinfo'; } | sed 's|^\./||' | while read -r key; do
  if curl -sfI -o /dev/null "https://nix.f10code.app/$key"; then continue; fi
  type=application/octet-stream
  [[ "$key" == *.narinfo ]] && type=text/x-nix-narinfo
  echo "Uploading $key"
  wrangler r2 object put "f10-nix/$key" --remote --jurisdiction eu --file "$key" \
    --cache-control "${immutable#Cache-Control: }" --content-type "$type" > /dev/null
done
