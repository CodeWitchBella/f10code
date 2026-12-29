#!/usr/bin/env bash
# Replace, Remove environment and CLI pairing time, on the production onboarding, registry and connection stack.
# EXPECT=ignored: the gateway or the client predates Replace proofs; CLIENT=old as well when it is the client.
. "$(dirname "$0")/../env.sh"
exec "$HARNESS/common/run-suite.sh" pairing/lifecycle.ts
