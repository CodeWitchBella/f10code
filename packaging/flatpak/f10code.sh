#!/bin/sh
# Without fallback-x11 the window can only open on Wayland; say so instead of crashing.
# Like Chromium, an unset WAYLAND_DISPLAY means wayland-0.
socket="${WAYLAND_DISPLAY:-wayland-0}"
case "$socket" in /*) ;; *) socket="$XDG_RUNTIME_DIR/$socket" ;; esac
if [ ! -S "$socket" ]; then
  title="F10 Code needs Wayland"
  body="F10 Code's Flatpak runs on Wayland only, and this session has none. On X11, install the AppImage or the .deb from https://f10code.app instead."
  echo "$title: $body" >&2
  notify-send --app-name="F10 Code" --icon="$FLATPAK_ID" "$title" "$body" 2>/dev/null
  exit 1
fi
# Each launch gets its own /tmp; Chromium's single-instance socket must be where the next finds it.
export TMPDIR="$XDG_RUNTIME_DIR/app/$FLATPAK_ID"
exec zypak-wrapper /app/f10code/f10code "$@"
