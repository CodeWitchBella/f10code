#!/usr/bin/env bash
# Whether dl.f10code.app serves the host files of this checkout's nix/, as f10-vm-host.yml's step
# outputs hash, url, published and nix (whether the job needs Nix). Needs nothing installed: the
# hash is the one nixInputsHash (scripts/lib/vm-host-files.ts) computes.
set -euo pipefail

hash="$(git ls-files -z nix | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)"
url="https://dl.f10code.app/vm/host/$hash"
status="$(curl -sS -o /dev/null -w '%{http_code}' -I -H 'Cache-Control: no-cache' "$url/manifest.json")"
case "$status" in
  2??) published=true; nix=false; echo "::notice::$url is already published" ;;
  404) published=false; nix=true ;;
  *) echo "::error::HEAD $url/manifest.json answered $status"; exit 1 ;;
esac
printf 'hash=%s\nurl=%s\npublished=%s\nnix=%s\n' "$hash" "$url" "$published" "$nix" >>"${GITHUB_OUTPUT:-/dev/stdout}"
