import { withoutCrashingAllowlist } from "@t3tools/shared/devProxy";
import type * as Electron from "electron";

/**
 * Electron 44 crashes as a whole when a navigation answers with `Connection-Allowlist` and shows no
 * document (a download, a 204). `<object>` and `<embed>` navigate too, as type `object`.
 */
export function installConnectionAllowlistCrashGuard(
  session: Pick<Electron.Session, "webRequest">,
): void {
  session.webRequest.onHeadersReceived(
    { urls: ["http://*/*", "https://*/*"], types: ["mainFrame", "subFrame", "object"] },
    ({ statusCode, responseHeaders = {} }, callback) => {
      const headers = Object.entries(responseHeaders).flatMap(([name, values]) =>
        values.map((value): [string, string] => [name, value]),
      );
      const kept = withoutCrashingAllowlist(headers, statusCode);
      if (kept.length === headers.length) return callback({});
      const names = new Set(kept.map(([name]) => name));
      callback({
        responseHeaders: Object.fromEntries(
          Object.entries(responseHeaders).filter(([name]) => names.has(name)),
        ),
      });
    },
  );
}
