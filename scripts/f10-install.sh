#!/bin/sh
# Installs the F10 Code server and CLI (`f10`) from https://dl.f10code.app/releases. Needs only sh,
# tar, sha256sum, and curl or wget; no Node, npm, or compiler.
#
#   curl -fsSL https://dl.f10code.app/install.sh | sh
#
# Then `f10 service install` runs it as a systemd user service, except on Ubuntu, where the server
# needs the apt package. Remote access is off until you turn it on: `f10 pair` offers to, and prints
# a pairing link once it is.
#
# Environment (set the same again when running this again):
#   T3CODE_VERSION           exact version to install (default: the track's newest release)
#   F10CODE_CHANNEL          the track to follow from now on: stable or nightly (default: the one the
#                            installed `f10` follows, or stable without one)
#   T3CODE_HOME              F10 Code's home directory (default: ~/.f10)
#   T3CODE_INSTALL_BIN_DIR   where the `f10` command goes (default: ~/.local/bin)
#   T3CODE_RELEASE_BASE_URL  release feed (default: https://dl.f10code.app/releases)
#
# The archive is unpacked into $T3CODE_HOME/runtime/versions/<version>, the layout `f10 update`
# and `f10 service install` use. Upstream's scripts/install.sh does the same for T3 Code.
# Its f10-gateway goes to $T3CODE_HOME/gateway/bin; running this again is how it is updated.
set -eu

base_url="${T3CODE_RELEASE_BASE_URL:-https://dl.f10code.app/releases}"
base_url="${base_url%/}"
home_dir="${T3CODE_HOME:-$HOME/.f10}"
case "$home_dir" in /*) ;; *) home_dir="$PWD/$home_dir" ;; esac
bin_dir="${T3CODE_INSTALL_BIN_DIR:-$HOME/.local/bin}"
case "$bin_dir" in /*) ;; *) bin_dir="$PWD/$bin_dir" ;; esac
while [ "${home_dir%/}" != "$home_dir" ]; do home_dir="${home_dir%/}"; done
while [ "${bin_dir%/}" != "$bin_dir" ]; do bin_dir="${bin_dir%/}"; done

fail() {
  printf '\nf10 install: %s\n' "$1" >&2
  exit 1
}
step() { printf '  %s\n' "$1" >&2; }

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 3 --connect-timeout 30 "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -q --tries=3 --timeout=30 "$1" -O "$2"
  else
    fail "curl or wget is required"
  fi
}

[ "$(uname -s)" = Linux ] || fail "F10 Code's server runs on Linux; on $(uname -s), use the desktop app"
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 feed=latest-linux.yml ;;
  aarch64 | arm64) arch=arm64 feed=latest-linux-arm64.yml ;;
  *) fail "F10 Code's server runs agents in VMs, which need an x86-64 or ARM64 computer; this one is $(uname -m)" ;;
esac
command -v tar >/dev/null 2>&1 || fail "tar is required"
command -v sha256sum >/dev/null 2>&1 || fail "sha256sum is required"

# The first release with f10-gateway: its upstream base X.Y.Z and N, the commit count every F10
# version ends with (f10-release.sh cmd_version). No release has one yet; 587 is the count of the
# branch that adds it, which only grows when it merges. Set both to the first f10/v* tag with it.
first_gateway_release=0.1.16.587

# Whether release $1 is older than the first one with f10-gateway, comparing X.Y.Z, then N.
before_gateway() {
  gv="$1" gf="$first_gateway_release"
  case "$gv" in *-*) gv="${gv%%-*}.${gv##*.}" ;; *) gv="$gv.0" ;; esac
  while [ -n "$gf" ]; do
    ga="${gv%%.*}" gb="${gf%%.*}"
    case "$ga" in '' | *[!0-9]*) return 1 ;; esac
    [ "$ga" -lt "$gb" ] && return 0
    [ "$ga" -gt "$gb" ] && return 1
    gv="${gv#"$ga"}" gf="${gf#"$gb"}"
    gv="${gv#.}" gf="${gf#.}"
  done
  return 1
}

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

versions_dir="${home_dir}/runtime/versions" launcher="${bin_dir}/f10"
# What the launcher at $launcher runs, if it is one `launcher_script` below wrote.
launcher_target() {
  sed -n "2s/^exec '\(.*\)' \"\$@\"\$/\1/p" "$launcher" 2>/dev/null || true
}

version="${T3CODE_VERSION:-}"
pinned_version="$version"
# Both tracks install the same builds, so this file says which one updates follow. `f10 update` and
# the server read it (apps/server/src/cloud/releaseTrack.ts).
track_file="${home_dir}/runtime/track"
track=latest
case "${F10CODE_CHANNEL:-}" in
  nightly) track=nightly ;;
  stable) ;;
  '')
    if [ -f "$track_file" ]; then
      [ "$(cat "$track_file")" != nightly ] || track=nightly
    else
      # Nightly builds from before both tracks shared one name themselves.
      case "$(launcher_target)" in
        "${versions_dir}"/*-nightly.*/t3) track=nightly ;;
      esac
    fi
    ;;
  *) fail "F10CODE_CHANNEL is stable or nightly, not '${F10CODE_CHANNEL}'" ;;
esac
if [ -z "$version" ]; then
  feed="${track}${feed#latest}"
  if [ "$track" = nightly ]; then track_name=Nightly; else track_name=Stable; fi
  step "Finding the newest ${track_name} release..."
  if ! fetch "${base_url}/${feed}" "$work/feed"; then
    fail "could not read ${base_url}/${feed}"
  fi
  version="$(sed -n 's/^version:[[:space:]]*["'\'']\{0,1\}\([^"'\''[:space:]]*\).*/\1/p' "$work/feed" | head -n 1)"
fi
case "$version" in
  [0-9]*.[0-9]*.[0-9]*) ;;
  *) fail "'${version}' is not a release version" ;;
esac
case "$version" in *[!0-9A-Za-z.-]*) fail "'${version}' is not a release version" ;; esac

archive="t3-${version}-linux-${arch}.tar.gz"
target_dir="${versions_dir}/${version}"

# Always fetched and checked, even when this version's runtime is already here: the gateway is
# taken only from a verified archive, never from a runtime dir the server may have written.
step "Downloading F10 Code ${version}..."
fetch "${base_url}/v${version}/SHA256SUMS" "$work/SHA256SUMS" ||
  fail "could not download the checksums of ${version}"
listed() { grep -q " \*\{0,1\}$1\$" "$work/SHA256SUMS"; }
fetch_listed() {
  fetch "${base_url}/v${version}/$1" "$work/$1" || fail "could not download $1"
  [ "$(sha256sum < "$work/$1" | cut -d' ' -f1)" = "$(grep " \*\{0,1\}$1\$" "$work/SHA256SUMS" | cut -d' ' -f1)" ] ||
    fail "checksum mismatch for $1"
}
listed "$archive" || fail "F10 Code ${version} has no linux-${arch} archive"
fetch_listed "$archive"
# The signed description of the archive's gateway, which goes beside it. The gateway checks the
# signature itself and learns from it how old it is, so that the server can't hand it an older one.
# Releases from before signing list none.
signed_release=""
if listed gateway-release.json || listed gateway-release.json.sig; then
  signed_release=yes
  fetch_listed gateway-release.json
  fetch_listed gateway-release.json.sig
fi

# The service unit runs <home>/gateway/bin/f10-gateway (f10-gateway service.rs installed_gateway).
# It comes straight out of the verified archive into that dir, which the server's fence hides, so
# nothing the server can write (the staging dir below included) is ever copied there. Only this
# installer and the gateway's own signed update replace it.
gateway_member="$(tar -tzf "$work/${archive}" | grep -E '^(\./)?[^/]+/f10-gateway$' | head -n 1 || true)"
# Every release from the feed carries one (f10-release.sh refuses to publish without it); a server
# without one won't start. Only a T3CODE_VERSION from before f10-gateway installs without it.
if [ -z "$gateway_member" ]; then
  { [ -n "$pinned_version" ] && before_gateway "$version"; } ||
    fail "${archive} has no f10-gateway, which the server needs to start, so it can't be installed"
  step "${archive} has no f10-gateway (a release from before it); installing without it."
fi
gateway_bin="${home_dir}/gateway/bin"
gateway_tmp=""
if [ -n "$gateway_member" ]; then
  (umask 077 && mkdir -p "$gateway_bin")
  gateway_tmp="$(mktemp "${gateway_bin}/.f10-gateway.XXXXXX")"
  trap 'rm -rf "$work" "$gateway_tmp"' EXIT
  tar -xzf "$work/${archive}" -O "$gateway_member" > "$gateway_tmp"
  chmod 755 "$gateway_tmp"
fi

mkdir -p "$versions_dir"
staging="$(mktemp -d "${versions_dir}/.staging-XXXXXX")"
trap 'rm -rf "$work" "$staging" "$gateway_tmp"' EXIT
tar -xzf "$work/${archive}" -C "$staging" --strip-components=1
"${staging}/t3" --version >/dev/null || fail "the downloaded executable does not run on this machine"

if [ -n "$gateway_tmp" ]; then
  # Before the gateway: one that starts without them takes itself for a release of unknown age, and
  # remembers that.
  rm -f "${gateway_bin}/gateway-release.json" "${gateway_bin}/gateway-release.json.sig"
  if [ -n "$signed_release" ]; then
    cp "$work/gateway-release.json" "$work/gateway-release.json.sig" "$gateway_bin/"
  fi
  mv -f "$gateway_tmp" "${gateway_bin}/f10-gateway"
  gateway_tmp=""
  # An unsigned gateway knows no release, and `f10 update` must not call a newer one older. The hash
  # ties the version to this file. A signed gateway has gateway-release.json for that.
  rm -f "${gateway_bin}/installed-version"
  if [ ! -e "${gateway_bin}/gateway-release.json" ]; then
    printf '%s %s\n' "$(sha256sum < "${gateway_bin}/f10-gateway" | cut -d' ' -f1)" "$version" \
      > "${gateway_bin}/installed-version"
  fi
fi

if [ -f "${target_dir}/.install-complete" ] && [ "$(cat "${target_dir}/.install-complete")" = "$version" ]; then
  step "F10 Code ${version} was already unpacked; kept it."
  rm -rf "$staging"
else
  printf '%s\n' "$version" > "${staging}/.install-complete"
  rm -rf "$target_dir"
  mv "$staging" "$target_dir"
fi
trap 'rm -rf "$work"' EXIT

# The launcher is the script `f10 update` and `f10 install` write and later repoint, so it must
# match theirs byte for byte: #!/bin/sh, then exec '<executable>' "$@".
launcher_script() {
  printf "#!/bin/sh\nexec '%s' \"\$@\"\n" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}
if [ -e "$launcher" ] || [ -L "$launcher" ]; then
  # Replace only a launcher into this home's versions; anything else belongs to someone else.
  case "$(launcher_target)" in
    "${versions_dir}"/*/t3) ;;
    *) fail "another f10 is already at ${launcher}. Remove it and run this again, or run ${target_dir}/t3 directly." ;;
  esac
fi
mkdir -p "$bin_dir"
launcher_tmp="$(mktemp "${bin_dir}/.f10.XXXXXX")"
launcher_script "${target_dir}/t3" > "$launcher_tmp"
chmod 755 "$launcher_tmp"
mv -f "$launcher_tmp" "$launcher"
printf '%s\n' "$track" > "$track_file"
# Pruning keeps what recorded launchers point at; a background service cannot see bin_dir otherwise.
launchers="${home_dir}/runtime/launchers"
grep -qxF "$launcher" "$launchers" 2>/dev/null || printf '%s\n' "$launcher" >> "$launchers"

printf '\n  Installed F10 Code %s\n\n' "$version" >&2
case ":${PATH}:" in
  *":${bin_dir}:"*) ;;
  *) printf '  %s is not on your PATH yet. Add it and open a new terminal first.\n\n' "$bin_dir" >&2 ;;
esac
if [ "$(sed -n 's/^ID=//p' /etc/os-release 2>/dev/null | tr -d "\"'")" = ubuntu ]; then
  # /usr/bin: this install's f10 may come first on PATH, and its server is the one that can't start.
  if [ "$track" = nightly ]; then suite=nightly; else suite=stable; fi
  cat >&2 <<EOF
  On Ubuntu, the server can't start from this install. It needs the apt package:
    sudo curl -fsSLo /etc/apt/sources.list.d/f10code.sources https://dl.f10code.app/apt/${suite}.sources
    sudo apt update && sudo apt install f10code-server

  Then:
    /usr/bin/f10 service install    start it
    /usr/bin/f10 pair               connect another device

EOF
  exit 0
fi
cat >&2 <<'EOF'
  Next:
    f10 service install    start it (if it was already running: f10 service restart)
    f10 pair               connect another device

  Other devices can't connect until you turn on remote access. f10 pair offers to, or let the
  desktop app set it up: Settings → Environments → Add environment → SSH.

EOF
