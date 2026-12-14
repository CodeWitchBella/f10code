// `https://<web app>/pair#token=..&kh=..&nt=..&mb=..`: everything is in the fragment, so the web
// app's server never sees it. The parser ignores the origin: desktop accepts a pasted link from any.
import { isAllowedRtcServiceUrl, RtcPairingLinkFragment } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { canonicalPairingCode } from "./protocol.ts";

const FRAGMENT_KEYS = ["token", "kh", "nt", "mb"] as const;
const decodeFragment = Schema.decodeUnknownOption(RtcPairingLinkFragment);

export type RtcPairingLinkParse =
  | { readonly _tag: "NotRtc" }
  /** Looks like an RTC link but isn't a valid one; never fall back to another pairing flow. */
  | { readonly _tag: "Invalid" }
  | { readonly _tag: "Valid"; readonly fragment: RtcPairingLinkFragment };

/** A pasted link, a `/pair` URL, or a bare fragment (with or without `#`). */
export const parseRtcPairingLink = (input: string): RtcPairingLinkParse => {
  const hash = input.indexOf("#");
  const params = new URLSearchParams(hash === -1 ? input.trim() : input.slice(hash + 1));
  if (!params.has("kh") && !params.has("mb") && !params.has("nt")) return { _tag: "NotRtc" };
  if (FRAGMENT_KEYS.some((key) => params.getAll(key).length !== 1)) return { _tag: "Invalid" };
  const token = canonicalPairingCode(params.get("token") ?? "");
  const fragment = Option.flatMap(token, (code) =>
    decodeFragment({
      token: code,
      kh: params.get("kh"),
      nt: params.get("nt"),
      mb: params.get("mb"),
    }),
  );
  return Option.isSome(fragment)
    ? { _tag: "Valid", fragment: fragment.value }
    : { _tag: "Invalid" };
};

// `:` and `/` are legal in a fragment; leaving them unescaped keeps the QR code smaller.
const encodeValue = (value: string) =>
  encodeURIComponent(value).replace(/%3A/gi, ":").replace(/%2F/gi, "/");

/** None when `webAppUrl` isn't an https (or loopback http) base URL or the fragment is invalid. */
export const formatRtcPairingLink = (
  webAppUrl: string,
  fragment: RtcPairingLinkFragment,
): Option.Option<string> => {
  if (
    !isAllowedRtcServiceUrl(webAppUrl) ||
    Option.isNone(decodeFragment(fragment)) ||
    Option.isNone(canonicalPairingCode(fragment.token))
  ) {
    return Option.none();
  }
  const base = new URL(webAppUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const query = FRAGMENT_KEYS.map((key) => `${key}=${encodeValue(fragment[key])}`).join("&");
  return Option.some(`${new URL("pair", base).href}#${query}`);
};
