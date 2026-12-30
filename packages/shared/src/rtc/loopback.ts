import { SPEECH_SYNTHESIS_AUDIO_PATH } from "@t3tools/contracts/readAloud";

const ORIGIN = "http://loopback.invalid";
const BRIDGE_BASE = /^\/[A-Za-z0-9_-]{22}\/$/;

/**
 * Whether `url` is a mobile loopback bridge base (`http://127.0.0.1:<port>/<secret>/`), under
 * which an RTC route's paths live, like the web's `/__f10/env/<id>/`.
 *
 * @public
 */
export const isLoopbackBridgeBase = (url: URL): boolean =>
  url.protocol === "http:" && url.hostname === "127.0.0.1" && BRIDGE_BASE.test(url.pathname);
// Escaped separators or dots, backslashes and control characters: the server's URL parsing and
// router could resolve them to a route other than the prefix matched here.
const AMBIGUOUS = /%(2f|5c|2e)|\\|[\u0000-\u001f\u007f]/i;

/**
 * Whether a mobile loopback bridge may forward `rest` (path and query) over an RTC route's
 * "http" channel: read-only loads only (signed assets, the read-aloud stream). Any other app on
 * the phone can reach loopback, so nothing that changes state or carries a session belongs here.
 *
 * @public
 */
export const isLoopbackReadPath = (rest: string): boolean => {
  if (!rest.startsWith("/") || rest.includes("//") || AMBIGUOUS.test(rest)) return false;
  let url: URL;
  try {
    url = new URL(rest, ORIGIN);
  } catch {
    return false;
  }
  // Anything URL parsing rewrites (dot segments, a fragment) is refused rather than resolved.
  if (url.origin !== ORIGIN || url.pathname + url.search !== rest) return false;
  return (
    url.pathname.startsWith("/api/assets/") ||
    (url.pathname === SPEECH_SYNTHESIS_AUDIO_PATH && url.search !== "")
  );
};
