/**
 * The main window's permission requests. `media` must stay granted to the window itself:
 * Chromium otherwise hides host candidates behind mDNS and drops loopback, which the window's
 * own environment needs to work offline.
 */
export const grantsMainWindowPermission = (permission: string): boolean =>
  // Chromium asks this before handing a navigation to an OS protocol handler, and grants it when
  // nothing answers. External links are opened through ElectronShell only.
  permission !== "openExternal";

/**
 * The main window's permission checks. Chromium lifts mDNS hiding of ICE candidates for a frame
 * whose `media` check passes, and Electron passes every check when no handler answers; an MCP app
 * allowed camera or microphone would then read the host's raw addresses. Only top frames pass.
 */
export const grantsMainWindowPermissionCheck = (
  permission: string,
  isMainFrame: boolean,
): boolean => permission !== "media" || isMainFrame;
