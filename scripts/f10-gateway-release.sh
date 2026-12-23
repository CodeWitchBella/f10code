#!/usr/bin/env bash
# Checks that a release's f10-gateway is the one gateway-release.json and its signature describe.
# scripts/f10-{release,apt,flatpak}.sh run it on what they are about to publish. It needs only
# OpenSSL 3.5 and jq, and never runs the gateway: that came through the bucket, and these jobs hold
# keys the bucket's writers don't have.
# Runbook: docs/operations/06_f10-release.md#gateway-signing-keys.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/f10-gateway-release.sh check <f10-gateway> <dir> <version> <x64|arm64> [commit]

Checks gateway-release.json and gateway-release.json.sig in dir: signed by a key this checkout's
release-keys.txt lists, and describing exactly this gateway as this architecture's in this version.
A release's gateways share the two files, which must name both architectures. While release-keys.txt
lists no key, the gateway may trust none either, and there must be neither file.

With commit, the one the release is built from and this checkout is at, the gateway must also trust
exactly the listed keys, and the signed time must be the commit's.
USAGE
}

root="$(cd "$(dirname "$0")/.." && pwd)"
keys_file="$root/nix/f10-rtc-native/gateway/src/update/release-keys.txt"

# As nix/f10-rtc-native/gateway/src/update/release.rs and crypto/src/composite.rs (RFC 10073).
context=f10-gateway-release/v1
label=COMPSIG-MLDSA87-ECDSA-P384-SHA512
public_key_length=2689
mldsa_public_length=2592
mldsa_signature_length=4627

work=""
log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# A line that is no key is an error: skipping it could leave none, which means unsigned.
listed_keys() {
  LC_ALL=C awk '/^#/ || /^$/ { next }
    !/^[^ ]+ [A-Za-z0-9+\/]+==$/ || length($2) != 3588 { print FILENAME ":" NR " is no key" >"/dev/stderr"; exit 1 }
    { print $2 }' "$keys_file" | LC_ALL=C sort
}

# release-keys.txt is compiled in as text. A key is 2689 bytes, so 3588 characters of base64.
compiled_keys() {
  LC_ALL=C tr -cs 'A-Za-z0-9+/=' '\n' <"$1" | { LC_ALL=C grep -oE '[A-Za-z0-9+/]{3586}==' || true; } | LC_ALL=C sort
}

# Whether the RFC 10073 signature $2 of the file $1 is by the base64 public key $3: both halves must
# verify.
signed_by() {
  local manifest="$1" signature="$2" key="$work/key"
  base64 -d <<<"$3" >"$key"
  [[ "$(stat -c %s "$key")" == "$public_key_length" ]] || die "$keys_file lists a key of the wrong length"
  # Each half's SubjectPublicKeyInfo header, then its raw key.
  { printf '\x30\x82\x0a\x32\x30\x0b\x06\x09\x60\x86\x48\x01\x65\x03\x04\x03\x13\x03\x82\x0a\x21\x00'
    head -c "$mldsa_public_length" "$key"; } >"$work/mldsa.der"
  { printf '\x30\x76\x30\x10\x06\x07\x2a\x86\x48\xce\x3d\x02\x01\x06\x05\x2b\x81\x04\x00\x22\x03\x62\x00'
    tail -c "+$((mldsa_public_length + 1))" "$key"; } >"$work/ecdsa.der"
  { printf 'CompositeAlgorithmSignatures2025%s' "$label"
    printf "\\x$(printf %02x "${#context}")%s" "$context"
    openssl dgst -sha512 -binary "$manifest"; } >"$work/message"
  head -c "$mldsa_signature_length" "$signature" >"$work/mldsa.sig"
  tail -c "+$((mldsa_signature_length + 1))" "$signature" >"$work/ecdsa.sig"
  openssl pkeyutl -verify -pubin -keyform DER -inkey "$work/mldsa.der" -rawin -in "$work/message" \
    -sigfile "$work/mldsa.sig" -pkeyopt "context-string:$label" >/dev/null 2>&1 &&
    openssl dgst -sha384 -verify "$work/ecdsa.der" -keyform DER -signature "$work/ecdsa.sig" \
      "$work/message" >/dev/null 2>&1
}

cmd_check() {
  local gateway="$1" dir="$2" version="$3" arch="$4" commit="${5:-}" compiled listed key target seq=null signed=false
  local manifest="$dir/gateway-release.json" signature="$dir/gateway-release.json.sig"
  case "$arch" in
    x64 | amd64) target=x86_64-unknown-linux-musl ;;
    arm64) target=aarch64-unknown-linux-musl ;;
    *) die "no gateway is signed for $arch" ;;
  esac
  [[ -f "$gateway" ]] || die "$gateway is missing"
  compiled="$(compiled_keys "$gateway")"
  listed="$(listed_keys)"
  if [[ -n "$commit" ]]; then
    [[ "$compiled" == "$listed" ]] ||
      die "the gateway of $version does not trust exactly the keys release-keys.txt lists"
    seq="$(git -C "$root" show -s --format=%ct "$commit^{commit}")"
  fi
  # Only this checkout says whether to sign: the build may come from the bucket.
  if [[ -z "$listed" ]]; then
    [[ -z "$compiled" ]] || die "the gateway of $version trusts a key, but release-keys.txt lists none"
    [[ ! -e "$manifest" && ! -e "$signature" ]] || die "$version is signed, but release-keys.txt lists no key"
    log "release-keys.txt lists no key, so $version is not signed"
    return
  fi
  [[ -f "$manifest" && -f "$signature" ]] ||
    die "$version is not signed, but release-keys.txt lists keys (docs/operations/06_f10-release.md#gateway-signing-keys)"

  openssl list -signature-algorithms | grep -i 'ML-DSA-87' >/dev/null || die "OpenSSL 3.5 or newer is needed"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  for key in $listed; do
    if signed_by "$manifest" "$signature" "$key"; then signed=true; fi
  done
  [[ "$signed" == true ]] || die "no key release-keys.txt lists signed gateway-release.json of $version"
  jq -e --arg version "$version" --argjson seq "$seq" --arg target "$target" --arg sha256 "$(sha256sum "$gateway" | cut -d' ' -f1)" \
    --argjson size "$(stat -Lc %s "$gateway")" '
    (.seq | type == "number") and del(.files) == {
      v: 1, product: "f10-gateway", version: $version, seq: ($seq // .seq)
    } and (.files | map(.target) | sort == ["aarch64-unknown-linux-musl", "x86_64-unknown-linux-musl"])
      and any(.files[]; . == {target: $target, sha256: $sha256, size: $size})' "$manifest" >/dev/null ||
    die "gateway-release.json is not for this $arch gateway in $version: $(head -c 1000 "$manifest")"
  log "The $arch gateway of $version is the signed one"
}

case "${1:-}" in
  check) (($# == 5 || $# == 6)) || { usage >&2; exit 2; }; cmd_check "${@:2}" ;;
  -h | --help) usage ;;
  *) usage >&2; exit 2 ;;
esac
