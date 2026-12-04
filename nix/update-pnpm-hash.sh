#!/usr/bin/env bash
# Rewrites the pnpmDeps hash in nix/unwrapped.nix for the current
# pnpm-lock.yaml. Builds with a fake hash, because a stale one can match a
# fetch already in the Nix store and pass unnoticed.
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
file="$root/nix/unwrapped.nix"
pattern='^( *hash = ")(sha256-[A-Za-z0-9+/=]+)(";)$'
fake=sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=

if [[ $(grep -cE "$pattern" "$file") != 1 ]]; then
  echo "Expected exactly one 'hash = \"sha256-...\";' line in $file" >&2
  exit 1
fi
old=$(sed -nE "s|$pattern|\\2|p" "$file")
new=

restore() { [[ -n $new ]] || sed -i -E "s|$pattern|\\1$old\\3|" "$file"; }
trap restore EXIT

sed -i -E "s|$pattern|\\1$fake\\3|" "$file"
log=$(nix build "$root#default.unwrapped.pnpmDeps" --no-link 2>&1) || true
new=$(sed -nE 's/^[[:space:]]*got:[[:space:]]*(sha256-[A-Za-z0-9+/=]+).*/\1/p' <<<"$log" | head -n 1)
if [[ -z $new ]]; then
  echo "$log" >&2
  echo "The build reported no hash; $file is unchanged." >&2
  exit 1
fi

sed -i -E "s|$pattern|\\1$new\\3|" "$file"
if [[ $new == "$old" ]]; then
  echo "pnpmDeps hash unchanged: $new"
else
  echo "pnpmDeps hash: $old -> $new"
fi
