import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";

export const WEBHOOK_ROUTE_PREFIX = "/api/hooks";

/** What `webhookPath` writes and the gateway's public route takes: nothing in it needs decoding. */
export const WEBHOOK_SEGMENT = "[A-Za-z0-9_-]+";

/**
 * Hook ids hold `:`, `.` and more. The gateway matches the route on raw bytes and refuses every
 * escape, so the id travels as base64url.
 */
const encodeHookId = (hookId: string) => Base64Url.encode(hookId);

/** The longest path segment the router matches. The gateway takes hook ids of the same length. */
export const MAX_PATH_SEGMENT = 1024;

export const webhookPath = (hookId: string, token: string) =>
  `${WEBHOOK_ROUTE_PREFIX}/${encodeHookId(hookId)}/${token}`;

/** The hook id of a path segment; undefined unless `encodeHookId` writes exactly that segment. */
export const decodeHookId = (segment: string): string | undefined => {
  const decoded = Base64Url.decodeString(segment);
  return Result.isSuccess(decoded) && encodeHookId(decoded.success) === segment
    ? decoded.success
    : undefined;
};
