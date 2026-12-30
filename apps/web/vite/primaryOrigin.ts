import { isLoopbackHost } from "@t3tools/shared/preview";

/**
 * VITE_HTTP_URL and VITE_WS_URL become the app's own server, which may connect without end-to-end
 * encryption. A build that baked in another machine would bypass the direct connections switch.
 */
export function assertPrimaryIsThisMachine(urls: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(urls)) {
    // Resolved like the app does, so `//host` counts as that host.
    if (value && !isLoopbackHost(new URL(value, "http://localhost").hostname)) {
      throw new Error(
        `${name} names another machine, and F10 only connects to those end-to-end encrypted. Unset it in the environment and in .env files to build.`,
      );
    }
  }
}
