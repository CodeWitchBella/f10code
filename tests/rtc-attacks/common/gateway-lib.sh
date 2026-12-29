# Sourced after env.sh: starting one f10-gateway with Node as its child, and the only way the
# harness turns remote access on. The gateway's defaults are the F10-hosted ntfy and STUN servers,
# so `gw_enable_remote` reads back what is saved and refuses unless both are this machine's (or, for
# a release build that takes no local ntfy, names and addresses that lead nowhere).
S=$RUN/servers; mkdir -p "$S"
# No gateway starts where the F10-hosted servers can be reached, whatever its settings say.
for n in ntfy.f10code.app stun.f10code.app; do
  if getent ahosts "$n" | cut -d" " -f1 | grep -qvxE '192\.0\.2\.1|100::1'; then
    echo "REFUSED: $n is reachable here; start the suites with run.sh" >&2; exit 1
  fi
done
gw_state() { echo "$S/base-$1/gateway"; }
gw() { local n=$1; shift; "$F10_GATEWAY_BIN" "$@" --state "$(gw_state "$n")"; }
gw_config() { gw "$1" config get | sed -n "s/^$2 = //p"; }

# This machine's own addresses only; a name could resolve anywhere.
is_local_ip() { [[ "$1" =~ ^127\.[0-9.]+$ ]] || ip -4 -o addr show | awk '{sub("/.*","",$4); print $4}' | grep -qxF "$1"; }
# 192.0.2.0/24 (TEST-NET-1) is routed nowhere; .invalid never resolves (RFC 6761).
is_nowhere() { [[ "$1" =~ ^192\.0\.2\.[0-9]+$ || "$1" =~ \.invalid$ ]]; }
url_host() { printf %s "$1" | sed -E 's#^[a-z]+:(//)?##; s#[:/].*$##'; }

gw_enable_remote() { # name
  local key value host
  for key in ntfy-url stun-url; do
    value=$(gw_config "$1" $key); host=$(url_host "$value")
    if [ -z "$host" ] || ! { is_local_ip "$host" || is_nowhere "$host"; }; then
      echo "REFUSED: $1's $key is '${value}', not a local or unroutable address; remote access stays off" >&2
      return 1
    fi
  done
  gw "$1" config set remote-enabled true > /dev/null
}

# A clean environment and a scratch HOME: nothing of the shell's F10 instance (T3CODE_*, F10_*) or
# the user's provider logins reaches the server under test. XDG_RUNTIME_DIR stays the real one (the
# admin socket's folder there is keyed by the state path).
gw_start() { # name port: starts the dev gateway in the background; PID in $S/<name>.pid
  local n=$1 port=$2 base=$S/base-$1
  mkdir -p "$base/home" "$base/userdata"; mkdir -p -m 700 "$base/gateway"
  (cd "$REPO/apps/server" && exec env -i HOME="$base/home" PATH="$PATH" LANG=C.UTF-8 XDG_RUNTIME_DIR="$XDG_RUNTIME_DIR" \
    ${RUST_BACKTRACE:+RUST_BACKTRACE=$RUST_BACKTRACE} \
    "$F10_GATEWAY_BIN" run --dev --link-fd 8 --state "$base/gateway" --node-state "$base/userdata" \
    -- "$(command -v node)" ${NODE_ARGS:-} src/bin.ts serve --base-dir "$base" --port "$port" --host 127.0.0.1 --log-level debug) \
    >> "$S/server-$n.log" 2>&1 < /dev/null &
  echo $! > "$S/$n.pid"
}
# Ready = the gateway answers and Node said HELLO (the environment is pinned in gateway.json).
gw_wait() { # name
  local i
  for i in $(seq 1 300); do
    gw "$1" config get > /dev/null 2>&1 && return 0
    kill -0 "$(cat "$S/$1.pid")" 2>/dev/null || { echo "gateway $1 exited:"; tail -20 "$S/server-$1.log"; return 1; }
    sleep 0.2
  done
  echo "gateway $1 not ready"; tail -20 "$S/server-$1.log"; return 1
}
