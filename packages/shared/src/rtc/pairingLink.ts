// `https://<web app>/pair#token=..&env=..&sig=..&kem=..&nt=..&mb=..`: everything is in the fragment,
// so the web app's server never sees it. The parser ignores the origin: desktop accepts a pasted
// link from any.
import { isAllowedRtcServiceUrl, RtcPairingLinkFragment } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  canonicalPairingCode,
  pinnedKeysFromLink,
  type VerifiedRtcPublicKeys,
} from "./protocol.ts";

const FRAGMENT_KEYS = ["token", "env", "sig", "kem", "nt", "mb"] as const;
/**
 * Any of these makes a link RTC-shaped. `kh` is not a parameter links carry; it is refused, never
 * handed to cookie pairing, so a stray one can't downgrade the link.
 */
export const RTC_PAIRING_LINK_PARAMS = ["env", "sig", "kem", "nt", "mb", "kh"] as const;
const decodeFragment = Schema.decodeUnknownOption(RtcPairingLinkFragment);

export type RtcPairingLinkParse =
  | { readonly _tag: "NotRtc" }
  /** Looks like an RTC link but isn't a valid one; never fall back to another pairing flow. */
  | { readonly _tag: "Invalid" }
  | {
      readonly _tag: "Valid";
      readonly fragment: RtcPairingLinkFragment;
      /** The fragment's keys, decompressed: the only keys a pairing offer may be sealed to. */
      readonly keys: VerifiedRtcPublicKeys;
    };

/** A pasted link, a `/pair` URL, or a bare fragment (with or without `#`). */
export const parseRtcPairingLink = (input: string): RtcPairingLinkParse => {
  const hash = input.indexOf("#");
  const params = new URLSearchParams(hash === -1 ? input.trim() : input.slice(hash + 1));
  if (!RTC_PAIRING_LINK_PARAMS.some((key) => params.has(key))) return { _tag: "NotRtc" };
  if (params.has("kh") || FRAGMENT_KEYS.some((key) => params.getAll(key).length !== 1)) {
    return { _tag: "Invalid" };
  }
  const token = canonicalPairingCode(params.get("token") ?? "");
  const fragment = Option.flatMap(token, (code) =>
    decodeFragment({
      ...Object.fromEntries(FRAGMENT_KEYS.map((key) => [key, params.get(key)])),
      token: code,
    }),
  );
  const keys = Option.flatMap(fragment, pinnedKeysFromLink);
  return Option.isSome(fragment) && Option.isSome(keys)
    ? { _tag: "Valid", fragment: fragment.value, keys: keys.value }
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
    Option.isNone(canonicalPairingCode(fragment.token)) ||
    Option.isNone(pinnedKeysFromLink(fragment))
  ) {
    return Option.none();
  }
  const base = new URL(webAppUrl);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const query = FRAGMENT_KEYS.map((key) => `${key}=${encodeValue(fragment[key])}`).join("&");
  return Option.some(`${new URL("pair", base).href}#${query}`);
};
