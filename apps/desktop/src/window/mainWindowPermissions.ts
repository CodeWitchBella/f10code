/**
 * The main window's permission requests. `media` must stay granted (and no permission check
 * handler may deny it): Chromium otherwise hides host candidates behind mDNS and drops loopback,
 * which the window's own environment needs to work offline.
 */
export const grantsMainWindowPermission = (permission: string): boolean =>
  // Chromium asks this before handing a navigation to an OS protocol handler, and grants it when
  // nothing answers. External links are opened through ElectronShell only.
  permission !== "openExternal";
