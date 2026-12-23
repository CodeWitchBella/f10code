#!/usr/bin/env bash
# Release smoke test of an f10-gateway binary (nix/flake.nix f10-gateway or f10-gateway-arm64), run
# on hardware of its own architecture by .github/workflows/release-desktop.yml before the binary
# goes into a server archive, and by hand on any build. It proves what a release must never ship:
#   - a dev build: `--version` without `+dev`, and `run --dev` refused as an unknown flag (exit 2);
#   - a build that trusts the published test key: `--version` without `+test-trust`;
#   - the debug-only test hatch F10_GATEWAY_TEST_UNFENCED: its name is not in the binary, and with
#     it set Node still runs fenced (it can't see the gateway's state) or the gateway refuses to
#     start where this host can't build the fence;
#   - another DTLS stack: the binary's embedded dependency list has str0m and dimpl (DTLS 1.3 only,
#     enforced by checks.f10-gateway's guards and refusal tests on the bytes the manifest pins) and
#     no OpenSSL.
# Runbook: docs/operations/06_f10-release.md.
set -euo pipefail

die() { printf 'f10-gateway smoke: %s\n' "$*" >&2; exit 1; }
[[ $# == 1 ]] || die "usage: scripts/f10-gateway-smoke.sh <f10-gateway>"
gateway="$(realpath "$1")"
[[ -x "$gateway" ]] || die "$gateway is not an executable"
# An emulator for another architecture's binary (qemu-aarch64 on x86-64), for a run by hand.
run=(${F10_GATEWAY_EMULATOR:+"$F10_GATEWAY_EMULATOR"} "$gateway")

work="$(mktemp -d "${RUNNER_TEMP:-${XDG_CACHE_HOME:-$HOME/.cache}}/f10-gateway-smoke.XXXXXX")"
pid=""
cleanup() {
  [[ -n "$pid" ]] && kill "$pid" 2>/dev/null && wait "$pid" 2>/dev/null
  rm -rf "$work"
}
trap cleanup EXIT

version="$("${run[@]}" --version)" || die "--version failed"
[[ "$version" == "f10-gateway "* && "$version" != *+dev* && "$version" != *+test-trust* ]] || die "not a release build: $version"
echo "ok: $version"

set +e
# A build that accepts --dev keeps restarting `true` instead of exiting.
timeout -k 5 20 "${run[@]}" run --dev --link-fd 8 --state "$work/s" --node-state "$work/n" -- true 2>"$work/dev.err"
code=$?
set -e
[[ $code != 124 && $code != 137 ]] || die "run --dev was accepted (still running after 20 s)"
if [[ $code != 2 ]] || ! grep -q 'unknown flag --dev' "$work/dev.err"; then
  die "run --dev must fail as an unknown flag (exit $code: $(cat "$work/dev.err"))"
fi
echo "ok: run --dev refused (exit 2)"

! LC_ALL=C grep -qa F10_GATEWAY_TEST_UNFENCED "$gateway" || die "the test hatch is compiled in"
echo "ok: no F10_GATEWAY_TEST_UNFENCED in the binary"

# The stub Node records whether it sees the gateway's state dir, which the fence hides.
state="$work/state"
node_state="$work/node"
mkdir -m 0700 "$state" "$node_state"
state="$(realpath "$state")"
node_state="$(realpath "$node_state")"
stub="if [ -e '$state/gateway.json' ] || [ -e '$state/admin.token' ]; then echo seen; else echo hidden; fi > '$node_state/result'; exec sleep 60"
F10_GATEWAY_TEST_UNFENCED=1 "${run[@]}" run --link-fd 8 --state "$state" --node-state "$node_state" \
  -- /bin/sh -c "$stub" >"$work/run.log" 2>&1 &
pid=$!
for _ in $(seq 100); do
  [[ -s "$node_state/result" ]] && break
  kill -0 "$pid" 2>/dev/null || break
  sleep 0.2
done
if [[ -s "$node_state/result" ]]; then
  result="$(cat "$node_state/result")"
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  pid=""
  [[ "$result" == hidden ]] || { cat "$work/run.log" >&2; die "with the test hatch set, Node runs unfenced"; }
  echo "ok: the hatch is ignored; Node ran fenced ($(grep -o 'fence: [a-z]*' "$work/run.log" | head -n1))"
elif ! kill -0 "$pid" 2>/dev/null; then
  wait "$pid" && code=0 || code=$?
  pid=""
  [[ $code != 0 ]] || { cat "$work/run.log" >&2; die "the gateway exited 0 without starting Node"; }
  echo "ok: the hatch is ignored; no fence on this host, so the gateway refused to start (exit $code):"
  sed 's/^/    /' "$work/run.log"
else
  cat "$work/run.log" >&2
  die "Node did not start within 20 s"
fi

# cargo-auditable's list: zlib-compressed JSON in the .dep-v0 section.
python3 -I - "$gateway" <<'EOF' || die "the dependency check failed"
import json, struct, sys, zlib
data = open(sys.argv[1], "rb").read()
# ELF64 little-endian (both release arches): the section headers, then the one named .dep-v0.
shoff, = struct.unpack_from("<Q", data, 0x28)
shentsize, shnum, shstrndx = struct.unpack_from("<HHH", data, 0x3A)
def section(i):
    name, _, _, _, offset, size = struct.unpack_from("<IIQQQQ", data, shoff + i * shentsize)
    return name, offset, size
_, names, _ = section(shstrndx)
for i in range(shnum):
    name, offset, size = section(i)
    if data[names + name:data.index(b"\0", names + name)] == b".dep-v0":
        packages = json.loads(zlib.decompress(data[offset:offset + size]))["packages"]
        break
else:
    sys.exit("no .dep-v0 section (not built with cargo-auditable)")
crates = {p["name"]: p["version"] for p in packages}
missing = [c for c in ("str0m", "dimpl", "aws-lc-rs") if c not in crates]
# ring is listed though never compiled (rustls-webpki's weak feature); deny.toml bans linking it.
banned = [c for c in ("openssl", "openssl-sys", "webrtc", "webrtc-dtls") if c in crates]
if missing or banned:
    sys.exit(f"dependency list: missing {missing}, banned {banned}")
print(f"ok: str0m {crates['str0m']}, dimpl {crates['dimpl']}, no OpenSSL")
EOF
