// `https://<web app>/pair#token=..&env=..&sig=..&kem=..&nt=..&mb=..`: everything is in the fragment,
// so the web app's server never sees it. `token` is the one-time code. Links people copy or share
// leave it out, and the person pairing types it. The parser ignores the origin: desktop accepts a pasted
// link from any. A guest link is the same with `/guest` and `&g=<share id>`.
import {
  isAllowedRtcServiceUrl,
  RtcCodelessPairingLinkFragment,
  RtcGuestShareId,
  RtcPairingLinkFragment,
} from "@t3tools/contracts/rtc";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DESKTOP_URL_SCHEME } from "../distribution.ts";
import { parseUrl } from "../url.ts";
import {
  canonicalPairingCode,
  pinnedKeysFromLink,
  type VerifiedRtcPublicKeys,
} from "./protocol.ts";

const PINNED_KEYS = ["env", "sig", "kem", "nt", "mb"] as const;
const FRAGMENT_KEYS = ["token", ...PINNED_KEYS] as const;
/**
 * Any of these makes a link RTC-shaped. `kh` is not a parameter links carry; it is refused, never
 * handed to cookie pairing, so a stray one can't downgrade the link.
 */
export const RTC_PAIRING_LINK_PARAMS = ["env", "sig", "kem", "nt", "mb", "kh", "g"] as const;
const decodeFragment = Schema.decodeUnknownOption(RtcPairingLinkFragment);
const decodePinned = Schema.decodeUnknownOption(RtcCodelessPairingLinkFragment);
const isShareId = Schema.is(RtcGuestShareId);

interface RtcLinkWithCode {
  readonly _tag: "Valid";
  readonly fragment: RtcPairingLinkFragment;
  /** The fragment's keys, decompressed: the only keys a pairing offer may be sealed to. */
  readonly keys: VerifiedRtcPublicKeys;
}

/** A whole pairing link without its one-time code, which the person types. Nothing dials it yet. */
interface RtcLinkWithoutCode {
  readonly _tag: "NeedsCode";
  readonly fragment: RtcCodelessPairingLinkFragment;
  readonly keys: VerifiedRtcPublicKeys;
}

export type RtcPairingLinkParse =
  | { readonly _tag: "NotRtc" }
  /** Looks like an RTC link but isn't a valid one; never fall back to another pairing flow. */
  | { readonly _tag: "Invalid" }
  | RtcLinkWithCode
  | RtcLinkWithoutCode
  /** Opens one thread to a guest: never paired as an environment. */
  | {
      readonly _tag: "Guest";
      readonly fragment: RtcPairingLinkFragment;
      readonly keys: VerifiedRtcPublicKeys;
      readonly shareId: RtcGuestShareId;
    };

/** A pasted link, a `/pair` or `/guest` URL, or a bare fragment (with or without `#`). */
export const parseRtcPairingLink = (input: string): RtcPairingLinkParse => {
  const hash = input.indexOf("#");
  const params = new URLSearchParams(hash === -1 ? input.trim() : input.slice(hash + 1));
  if (!RTC_PAIRING_LINK_PARAMS.some((key) => params.has(key))) return { _tag: "NotRtc" };
  if (params.has("kh") || PINNED_KEYS.some((key) => params.getAll(key).length !== 1)) {
    return { _tag: "Invalid" };
  }
  const pinned = decodePinned(Object.fromEntries(PINNED_KEYS.map((key) => [key, params.get(key)])));
  const keys = Option.flatMap(pinned, pinnedKeysFromLink);
  const tokens = params.getAll("token");
  if (Option.isNone(pinned) || Option.isNone(keys) || tokens.length > 1) {
    return { _tag: "Invalid" };
  }
  const shareIds = params.getAll("g");
  // A guest link that lost its `g` would pair like any other.
  const guest =
    shareIds.length > 0 || (hash !== -1 && /\/guest\/?(?:\?|$)/i.test(input.slice(0, hash)));
  const [token] = tokens;
  if (token === undefined) {
    return guest
      ? { _tag: "Invalid" }
      : { _tag: "NeedsCode", fragment: pinned.value, keys: keys.value };
  }
  const code = canonicalPairingCode(token);
  if (Option.isNone(code)) return { _tag: "Invalid" };
  const link = { fragment: { token: code.value, ...pinned.value }, keys: keys.value };
  if (!guest) return { _tag: "Valid", ...link };
  const [shareId] = shareIds;
  return shareIds.length === 1 && isShareId(shareId)
    ? { _tag: "Guest", ...link, shareId }
    : { _tag: "Invalid" };
};

/** The link with the code someone typed, or none if that isn't a code. */
export const withPairingCode = (
  link: RtcLinkWithoutCode,
  typed: string,
): Option.Option<RtcLinkWithCode> =>
  Option.map(canonicalPairingCode(typed), (token) => ({
    _tag: "Valid",
    fragment: { token, ...link.fragment },
    keys: link.keys,
  }));

/** `XXXX-XXXX-XXXX`, for reading aloud and typing; `canonicalPairingCode` reads it back. */
const formatPairingCode = (code: string) => code.match(/.{1,4}/g)?.join("-") ?? code;

/** Whether both links open the same pairing, whatever either says about the code. */
export const isSamePairingLink = (
  a: RtcCodelessPairingLinkFragment,
  b: RtcCodelessPairingLinkFragment,
) => PINNED_KEYS.every((key) => a[key] === b[key]);

/** What people copy, share or print instead of a full link: either part alone can't pair. */
export interface SplitRtcPairingLink {
  readonly link: string;
  readonly code: string;
}

/**
 * Takes the code out of the full link the gateway issued. Only a QR code and a program that pairs
 * by itself (SSH) get the full one. None for anything but a pairing link with its code.
 */
export const splitRtcPairingLink = (url: string): Option.Option<SplitRtcPairingLink> => {
  const parsed = parseRtcPairingLink(url);
  const hash = url.indexOf("#");
  if (parsed._tag !== "Valid" || hash === -1) return Option.none();
  const { token, ...pinned } = parsed.fragment;
  return Option.some({
    link: `${url.slice(0, hash)}#${formatFragment(PINNED_KEYS, pinned)}`,
    code: formatPairingCode(token),
  });
};

// `:` and `/` are legal in a fragment; leaving them unescaped keeps the QR code smaller.
const encodeValue = (value: string) =>
  encodeURIComponent(value).replace(/%3A/gi, ":").replace(/%2F/gi, "/");

const formatFragment = <K extends string>(
  keys: ReadonlyArray<K>,
  fragment: Readonly<Record<K, string>>,
) => keys.map((key) => `${key}=${encodeValue(fragment[key])}`).join("&");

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
  return Option.some(`${new URL("pair", base).href}#${formatFragment(FRAGMENT_KEYS, fragment)}`);
};

/** Stands for a pairing link the desktop app was opened with and can't use, without its contents. */
export const REFUSED_PAIRING_APP_LINK = `${DESKTOP_URL_SCHEME}://pair`;

/** Opens the desktop app with the link filled in, and its code if `fragment` has one. */
export const formatPairingAppLink = (
  fragment: RtcPairingLinkFragment | RtcCodelessPairingLinkFragment,
): string =>
  `${REFUSED_PAIRING_APP_LINK}#${
    "token" in fragment
      ? formatFragment(FRAGMENT_KEYS, fragment)
      : formatFragment(PINNED_KEYS, fragment)
  }`;

/**
 * The pairing link in a `<scheme>://pair#…` the system opened the app with, rebuilt from its
 * address, keys and code; `REFUSED_PAIRING_APP_LINK` if it isn't a pairing link; null for any other
 * URL, upstream's `?pairingUrl=` included.
 */
export const readPairingAppLink = (value: string, scheme = DESKTOP_URL_SCHEME): string | null => {
  const url = parseUrl(value);
  if (
    url?.protocol !== `${scheme}:` ||
    url.host !== "pair" ||
    (url.pathname !== "" && url.pathname !== "/") ||
    `${url.search}${url.username}${url.password}` !== ""
  ) {
    return null;
  }
  const parsed = parseRtcPairingLink(url.hash);
  return parsed._tag === "Valid" || parsed._tag === "NeedsCode"
    ? formatPairingAppLink(parsed.fragment)
    : REFUSED_PAIRING_APP_LINK;
};
