/** Vite's proxy and the server's dev 404 handler must share prefixes to avoid index.html responses or redirect loops. */
export const DEV_PROXIED_PATH_PREFIXES = ["/api", "/oauth", "/.well-known", "/ws", "/mcp"] as const;

/**
 * The app's own paths: environment HTTP over RTC lives under `RTC_ENV_HTTP_PATH_PREFIX`, served by
 * the app's Service Worker. Servers answer 404 here, so an uncontrolled load never gets the SPA.
 */
const APP_RESERVED_PATH_PREFIX = "/__f10/";
export const RTC_ENV_HTTP_PATH_PREFIX = "/__f10/env/";
/** Desktop serves agent HTML over RTC from `f10render://<grantId>/`, one opaque origin per grant. */
export const DESKTOP_RENDER_FRAME_SCHEME = "f10render";
/** Tags the preload's `window.postMessage` that hands the app window a render request and its port. */
export const DESKTOP_RENDER_FRAME_MESSAGE = "f10:render-frame-request";
/** Tags the preload's `window.postMessage` that hands the app window a preview tunnel pipe. */
export const DESKTOP_PREVIEW_PIPE_MESSAGE = "f10:preview-pipe";

// Environment content is same-origin with the app under the RTC prefix: it must never set the
// app's cookies or widen the Service Worker's scope.
const DROPPED_ENV_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "set-cookie2",
  "service-worker-allowed",
]);

/** An environment response's headers as the app's Service Worker or a render frame may serve them. */
export function envResponseHeaders(
  headers: Iterable<readonly [string, string]>,
  status: number,
): Array<[string, string]> {
  return withoutCrashingAllowlist(
    Array.from(headers, ([name, value]): [string, string] => [name, value]),
    status,
  ).filter(([name]) => !DROPPED_ENV_RESPONSE_HEADERS.has(name.toLowerCase()));
}

const SHOWN_DOCUMENT_TYPE =
  /^\s*(?:text\/(?:html|xml|xsl)|application\/(?:(?:xhtml|rss|atom)\+)?xml|image\/svg\+xml)\s*(?:;|$)/i;

/**
 * Keeps a page offline where a content policy can't (WebRTC, name lookups; Chromium 152+). An SVG
 * or XML file can ask for lookups too, but nothing else may have the header: Electron 44 crashes
 * when a navigation that has it shows no document (a download, a 204).
 */
export const connectionAllowlistHeaders = (
  contentType: string | null | undefined,
  status = 200,
): Record<string, string> =>
  status !== 204 && status !== 205 && SHOWN_DOCUMENT_TYPE.test(contentType ?? "")
    ? { "Connection-Allowlist": "(response-origin)" }
    : {};

/**
 * Drops `Connection-Allowlist` unless the answer surely shows a document: Electron 44 crashes as a
 * whole when a navigation that has it shows none.
 */
export function withoutCrashingAllowlist(
  headers: Array<[string, string]>,
  status: number,
): Array<[string, string]> {
  const values = (wanted: string) =>
    headers.filter(([name]) => name.toLowerCase() === wanted).map(([, value]) => value);
  const types = values("content-type");
  const showsDocument =
    types.length === 1 &&
    !types[0]!.includes(",") &&
    values("content-disposition").length === 0 &&
    "Connection-Allowlist" in connectionAllowlistHeaders(types[0], status);
  return showsDocument
    ? headers
    : headers.filter(([name]) => !/^connection-allowlist(?:-report-only)?$/i.test(name));
}

export function isAppReservedPath(pathname: string): boolean {
  return pathname === "/__f10" || pathname.startsWith(APP_RESERVED_PATH_PREFIX);
}

export const DESKTOP_FRONTEND_HEADER = "x-t3code-desktop-frontend";
export const DESKTOP_FRONTEND_KEY = "x-t3code-frontend-key";
export const DESKTOP_FRONTEND_PROOF = "x-t3code-frontend-proof";
export const DESKTOP_FRONTEND_WATCH_PATH = "/@t3code/desktop-frontend";
// Desktop treats a silent watch connection as gone after three missed heartbeats.
export const DESKTOP_FRONTEND_HEARTBEAT_MS = 15_000;
// Signed responses are buffered whole on both sides, so cap them.
export const DESKTOP_FRONTEND_MAX_BYTES = 64 * 1024 * 1024;

export function isDevProxiedPath(pathname: string): boolean {
  return DEV_PROXIED_PATH_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );
}

export const DESKTOP_FRONTEND_KEY_TYPE = "ml-dsa-44";

/** Takes the hex SHA-256 of the encoded public key; ML-DSA keys are too long to compare by eye. */
export function frontendFingerprint(publicKeyDigest: string) {
  return publicKeyDigest.slice(0, 24).replace(/.{4}(?=.)/g, "$& ");
}

// Vite derives HMR from import.meta.url (t3code://app on desktop) and otherwise
// falls back to the dev machine's loopback address, which may be a different host.
export function desktopViteClient(code: string, target: URL) {
  return code
    .replaceAll("import.meta.url", JSON.stringify(target.origin + target.pathname))
    .replace(/const directSocketHost = .*?;/, "const directSocketHost = socketHost;");
}

export function frontendProof(
  challenge: string,
  instance: string,
  url?: string,
  status?: number,
  type?: string,
  digest?: string,
) {
  return new TextEncoder().encode(
    JSON.stringify(["t3code-frontend-v1", challenge, instance, url, status, type, digest]),
  );
}
