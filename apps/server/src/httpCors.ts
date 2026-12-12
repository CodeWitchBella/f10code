import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";
import { DESKTOP_URL_SCHEME, UPSTREAM_DESKTOP_URL_SCHEME } from "@t3tools/shared/distribution";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

// Upstream's desktop app can still use this server, as this app can use upstream's.
export const DESKTOP_RENDERER_ORIGINS = [DESKTOP_URL_SCHEME, UPSTREAM_DESKTOP_URL_SCHEME].flatMap(
  (scheme) => [`${scheme}://app`, `${scheme}-dev://app`],
);

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
