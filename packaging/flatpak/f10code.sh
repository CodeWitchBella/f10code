#!/bin/sh
# Without fallback-x11 the window can only open on Wayland; say so instead of crashing.
# Like Chromium, an unset WAYLAND_DISPLAY means wayland-0.
socket="${WAYLAND_DISPLAY:-wayland-0}"
case "$socket" in /*) ;; *) socket="$XDG_RUNTIME_DIR/$socket" ;; esac
if [ ! -S "$socket" ]; then
  title="F10 Code needs Wayland"
  body="F10 Code's Flatpak runs on Wayland only, and this session has none. Log in to a Wayland session to use it."
  echo "$title: $body" >&2
  notify-send --app-name="F10 Code" --icon="$FLATPAK_ID" "$title" "$body" 2>/dev/null
  exit 1
fi
# Each launch gets its own /tmp; Chromium's single-instance socket must be where the next finds it.
# Not through $XDG_RUNTIME_DIR/app, a link to the same folder that the server can replace.
export TMPDIR="/run/flatpak/app/$FLATPAK_ID"
exec zypak-wrapper /app/f10code/f10code "$@"
