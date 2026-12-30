import type { RtcPairingLinkFragment } from "@t3tools/contracts/rtc";
import { parseRtcPairingLink, RTC_PAIRING_LINK_PARAMS } from "@t3tools/shared/rtc/pairingLink";

export type RtcPairingRequest =
  | { readonly _tag: "Valid"; readonly fragment: RtcPairingLinkFragment }
  /** Looked like an RTC link but wasn't one: refused, never retried as cookie pairing. */
  | { readonly _tag: "Invalid" }
  /** A guest link, which opens at /guest and never pairs an environment. */
  | { readonly _tag: "Guest" };

/** Where the page runs, which decides whether it may save another environment. */
export type RtcPairingHost = "static" | "signed-in" | "signed-out";

const LINK_PARAMS = ["token", ...RTC_PAIRING_LINK_PARAMS] as const;

// Survives the route reloads the stripped URL and the redirect to /pair cause.
let pending: RtcPairingRequest | null = null;

/**
 * Takes an RTC pairing link out of the address bar and remembers it while the page stays on
 * /pair. Runs before anything else reads the URL: cookie pairing would post `#token` to this
 * page's own server, which is not the environment the link names.
 */
export function takeRtcPairingRequest(
  pathname: string,
  history: Pick<History, "replaceState" | "state"> = window.history,
  href: string = window.location.href,
): RtcPairingRequest | null {
  const parsed = parseRtcPairingLink(href);
  if (parsed._tag === "NotRtc") {
    if (pathname !== "/pair") pending = null;
    return pending;
  }
  const stripped = new URL(href);
  stripped.hash = "";
  for (const param of LINK_PARAMS) stripped.searchParams.delete(param);
  history.replaceState(history.state, "", stripped.toString());
  pending =
    parsed._tag === "Valid" ? { _tag: "Valid", fragment: parsed.fragment } : { _tag: parsed._tag };
  return pending;
}

export function __resetRtcPairingRequestForTests() {
  pending = null;
}
