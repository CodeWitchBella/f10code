#!/usr/bin/env bash
# Starts environment <name> again on its kept state (the settings, checked when it was first set up,
# are in its gateway.json). The caller stopped the old one.
set -euo pipefail
. "$(dirname "$0")/../env.sh"
. "$HARNESS/common/gateway-lib.sh"
gw_start "$1" "$([ "$1" = a ] && echo $PORT_A || echo $PORT_B)"
gw_wait "$1"
