#!/bin/sh
# Each launch gets its own /tmp; Chromium's single-instance socket must be where the next finds it.
export TMPDIR="$XDG_RUNTIME_DIR/app/$FLATPAK_ID"
exec zypak-wrapper /app/f10code/f10code "$@"
