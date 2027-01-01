# Import browser sessions

Import cookies from another browser into the desktop app's [preview browser](./browser.md) so you can reuse existing signed-in sessions.

> This is only for [threads from before](./vm-threads.md#threads-from-before): the browser in VM threads has no profiles.

## Import a profile

1. Close the source browser.
2. Open **Settings → Browser → Browser profiles → Add profile** and choose a browser under **Import from**.
3. Allow any OS keyring unlock prompt.

This is a one-time copy—later login changes stay separate, and some sites may still require signing in again.

## Limits

- Partitioned cookies are skipped. Administrators can disable cookie import via [managed policy](./managed-policy.md#other-capabilities).
