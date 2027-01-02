import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleArray,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// Wire shapes for end-to-end encrypted remote access: WebRTC signaled through a self-hosted ntfy.
// Sealing, signing and the checks on open live in `@t3tools/shared/rtc`.

/** ntfy refuses larger bodies with `message-size-limit: 4K`. */
const NTFY_MAX_BODY_BYTES = 4_079;

const base64Url = (length: number) =>
  Schema.String.check(Schema.isPattern(new RegExp(`^[A-Za-z0-9_-]{${length}}$`)));

/** Uncompressed P-384 point (97 bytes), base64url. Point validity is checked on import. */
export const RtcPublicKey = base64Url(130);
export type RtcPublicKey = typeof RtcPublicKey.Type;

/** Compressed P-384 point (49 bytes), base64url, as a pairing link carries it. */
export const RtcCompressedPublicKey = base64Url(66);
export type RtcCompressedPublicKey = typeof RtcCompressedPublicKey.Type;

export const RtcPublicKeys = Schema.Struct({ sig: RtcPublicKey, kem: RtcPublicKey });
export type RtcPublicKeys = typeof RtcPublicKeys.Type;

/** `rtc1:` + base64url(SHA-256(label ‖ signing key)); stored as the session's proof key thumbprint. */
export const RtcKeyId = Schema.String.check(Schema.isPattern(/^rtc1:[A-Za-z0-9_-]{43}$/));
export type RtcKeyId = typeof RtcKeyId.Type;

/** 128 random bits, base64url: offer and answer nonces. */
export const RtcNonce = base64Url(22);
export type RtcNonce = typeof RtcNonce.Type;

/** Chosen by the operator for the ntfy ACL `f10-in-<prefix>-*`; ntfy topics stay within 64 chars. */
export const RtcTopicPrefix = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,32}$/));
export type RtcTopicPrefix = typeof RtcTopicPrefix.Type;

/** The random part of a mailbox topic (128 bits, base64url), stored with its pairing link or session. */
export const RtcMailboxId = base64Url(22);
export type RtcMailboxId = typeof RtcMailboxId.Type;

/** Names one guest: its link and every browser that joined through it (128 random bits). */
export const RtcGuestShareId = base64Url(22);
export type RtcGuestShareId = typeof RtcGuestShareId.Type;

/** Full topic of a mailbox the environment reads: `f10-in-<prefix>-<128 random bits>`. */
export const RtcMailboxTopic = Schema.String.check(
  Schema.isPattern(/^f10-in-[A-Za-z0-9_-]{1,32}-[A-Za-z0-9_-]{22}$/),
);
export type RtcMailboxTopic = typeof RtcMailboxTopic.Type;

/** A client's per-attempt reply topic. */
export const RtcReplyTopic = Schema.String.check(Schema.isPattern(/^f10-reply-[A-Za-z0-9_-]{22}$/));
export type RtcReplyTopic = typeof RtcReplyTopic.Type;

/** ntfy and web app URLs: `https:` anywhere, `http:` only to loopback; no credentials, query or fragment. */
export function isAllowedRtcServiceUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  // WHATWG URL rewrites IPv4 forms like `127.1` to dotted quads; anything else is a domain name.
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(url.hostname);
  return (
    (url.protocol === "https:" || (url.protocol === "http:" && loopback)) &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash
  );
}

/** Run by the F10 team; sees both sides' public addresses and timing, nothing inside a connection. */
export const DEFAULT_RTC_STUN_URL = "stun:stun.f10code.app:443";

/** The F10 team's open ntfy, used without a token; it relays only sealed, signed frames. */
export const DEFAULT_RTC_NTFY_URL = "https://ntfy.f10code.app/";

// No leading zeros: some resolvers read `010` as octal.
const isIpv4 = (host: string) =>
  /^(0|[1-9]\d{0,2})(\.(0|[1-9]\d{0,2})){3}$/.test(host) &&
  host.split(".").every((octet) => Number(octet) <= 255);

const isDnsName = (host: string) =>
  host.length <= 253 &&
  host.split(".").every((label) => /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label)) &&
  // A numeric last label (`10.1`, `2130706433`, `0x7f000001`) is an IPv4 form, not a name.
  !/^(0x[0-9a-f]*|\d+)$/i.test(host.slice(host.lastIndexOf(".") + 1));

/** Loopback, unspecified or `localhost`: never a STUN server that can report a public address. */
const isLocalOnlyHost = (host: string) => {
  if (host.startsWith("[")) {
    const normalized = new URL(`http://${host}/`).hostname;
    return /^\[(::1?|::ffff:(7f[0-9a-f]{2}:[0-9a-f]+|0:0))\]$/.test(normalized);
  }
  const lower = host.toLowerCase();
  return (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "0.0.0.0" ||
    lower.startsWith("127.")
  );
};

/**
 * Why `value` is not a usable STUN URL, or undefined when it is. `stun:<host>[:<port>]` (RFC 7064):
 * a DNS name, a dotted IPv4 address or a bracketed IPv6 address, port 1–65535. No `stuns:`, query,
 * user info or zone id: Pion and browsers both take it. `local`: a well-formed URL naming a
 * local-only host, which is refused.
 */
export function rtcStunUrlProblem(value: string): "format" | "local" | undefined {
  const match = /^stun:(\[[0-9A-Fa-f:.]+\]|[^:[\]]+)(?::([1-9]\d{0,4}))?$/.exec(value);
  const host = match?.[1];
  const port = match?.[2];
  if (host === undefined) return "format";
  if (port !== undefined && Number(port) > 65_535) return "format";
  if (!isWellFormedHost(host)) return "format";
  return isLocalOnlyHost(host) ? "local" : undefined;
}

/** A DNS name, a dotted IPv4 address or a bracketed IPv6 address without a zone id. */
const isWellFormedHost = (host: string) =>
  host.startsWith("[")
    ? host.includes(":") && URL.canParse(`http://${host}/`)
    : isIpv4(host) || isDnsName(host);

/** `host:port`, port 1–65535; the host as in `rtcStunUrlProblem`. Says nothing about which binds are allowed. */
export const isRtcHostPort = (value: string): boolean => {
  const match = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]]+):([1-9]\d{0,4})$/.exec(value);
  return match !== null && Number(match[2]) <= 65_535 && isWellFormedHost(match[1] ?? "");
};

export const isRtcStunUrl = (value: string): boolean => rtcStunUrlProblem(value) === undefined;

export const RtcStunUrl = Schema.String.check(
  Schema.makeFilter(isRtcStunUrl, { expected: "a stun:host[:port] URL" }),
);
export type RtcStunUrl = typeof RtcStunUrl.Type;

/**
 * `stun` as answers and pins carry it: any short string, so a later, wider URL format doesn't
 * fail the whole answer. Clients use it only if `isRtcStunUrl` accepts it.
 */
const RtcAnsweredStun = Schema.String.check(Schema.isMaxLength(300));

export const RtcNtfyUrl = Schema.String.check(
  Schema.makeFilter(isAllowedRtcServiceUrl, { expected: "an https ntfy URL" }),
);
export type RtcNtfyUrl = typeof RtcNtfyUrl.Type;

export const RtcMessageType = Schema.Literals(["pair-offer", "offer", "pair-answer", "answer"]);
export type RtcMessageType = typeof RtcMessageType.Type;

/** The environment's build, so a client can explain a refusal without an HTTP descriptor. */
export const RtcServerInfo = Schema.Struct({
  /** Orchestration protocol version. */
  op: Schema.Int,
  /** Server version. */
  sv: TrimmedNonEmptyString,
});
export type RtcServerInfo = typeof RtcServerInfo.Type;

/** Reserved for TURN; phase 1 never sends it. */
export const RtcTurnCredentials = Schema.Struct({
  urls: Schema.Array(TrimmedNonEmptyString),
  username: TrimmedNonEmptyString,
  credential: TrimmedNonEmptyString,
  expiresAt: NonNegativeInt,
});
export type RtcTurnCredentials = typeof RtcTurnCredentials.Type;

export const RTC_ENVIRONMENT_NAME_MAX_LENGTH = 120;

const Sdp = Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(NTFY_MAX_BODY_BYTES));

const payloadFields = {
  v: Schema.Literal(1),
  env: EnvironmentId,
  kid: RtcKeyId,
  /** Milliseconds since the epoch. */
  iat: NonNegativeInt,
  nonce: RtcNonce,
};

const offerFields = {
  ...payloadFields,
  sdp: Sdp,
  reply: RtcReplyTopic,
  /** The `/ws` query string the client would have sent; the environment keeps only names it knows. */
  query: Schema.String.check(Schema.isMaxLength(1_024)),
};

export const RTC_DEVICE_LABEL_MAX_LENGTH = 80;

// Bidi overrides and zero-width characters could make one device's label pass for another's.
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}]/u;

/** A device's name in an environment's list: at pairing, on a pairing link, or renamed. */
export const RtcDeviceLabel = TrimmedNonEmptyString.check(
  Schema.isMaxLength(RTC_DEVICE_LABEL_MAX_LENGTH),
  Schema.makeFilter((label: string) => !HIDDEN_CHARACTER.test(label), {
    expected: "a label without control or format characters",
  }),
);
export type RtcDeviceLabel = typeof RtcDeviceLabel.Type;

/** `value` without the characters `RtcDeviceLabel` refuses; still to trim and clamp. */
export const withoutHiddenCharacters = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, "");

/**
 * The pairing a new one replaces: the device's old key id, and that key's signature over the new
 * one (`replacementProof`). The gateway ends the old session once the new one first connects;
 * without a valid proof it pairs all the same and ends nothing. Older gateways ignore it.
 */
const RtcPreviousPairing = Schema.Struct({
  kid: RtcKeyId,
  sig: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{128}$/)),
});
export type RtcPreviousPairing = typeof RtcPreviousPairing.Type;

/** Sealed in HPKE PSK mode with the pairing code; carries the client's new keys. */
export const RtcPairOffer = Schema.Struct({
  ...offerFields,
  typ: Schema.Literal("pair-offer"),
  keys: RtcPublicKeys,
  label: Schema.optionalKey(RtcDeviceLabel),
  prev: Schema.optionalKey(RtcPreviousPairing),
});
export type RtcPairOffer = typeof RtcPairOffer.Type;

/** Reconnect: only `kid`; the environment checks it against the keys stored at pairing. */
export const RtcOffer = Schema.Struct({ ...offerFields, typ: Schema.Literal("offer") });
export type RtcOffer = typeof RtcOffer.Type;

const answerFields = {
  ...payloadFields,
  /** The nonce of the offer this answers. */
  re: RtcNonce,
  srv: RtcServerInfo,
};

const acceptedAnswerFields = {
  ...answerFields,
  sdp: Sdp,
  /** Reserved for mailbox rotation; phase-1 clients ignore it. */
  next: Schema.optionalKey(RtcMailboxTopic),
  /**
   * The environment's ICE config, which the client saves with its pins and offers with: its STUN
   * server, absent when it has none. `turn` joins it later. Older clients ignore both.
   */
  stun: Schema.optionalKey(RtcAnsweredStun),
  turn: Schema.optionalKey(RtcTurnCredentials),
};

export const RtcPairAnswer = Schema.Struct({
  ...acceptedAnswerFields,
  typ: Schema.Literal("pair-answer"),
  keys: RtcPublicKeys,
  /** The device mailbox this client sends later offers to. */
  mb: RtcMailboxTopic,
  /** The environment's name, so the new entry has one before its first connection. */
  name: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isMaxLength(RTC_ENVIRONMENT_NAME_MAX_LENGTH)),
  ),
});
export type RtcPairAnswer = typeof RtcPairAnswer.Type;

export const RtcAnswer = Schema.Struct({ ...acceptedAnswerFields, typ: Schema.Literal("answer") });
export type RtcAnswer = typeof RtcAnswer.Type;

/** Reasons this build sends. Clients accept any string and show an unknown one as is. */
export const RtcKnownRefusalReason = Schema.Literals([
  "orchestration_protocol_incompatible",
  "revoked",
  /** A new device could not be saved, so it isn't paired; the link still works. */
  "state_unsaved",
  /** As many browsers as may opened the guest link already. */
  "guest_full",
]);
export type RtcKnownRefusalReason = typeof RtcKnownRefusalReason.Type;
// `string & {}` keeps the known values in editor completions.
export type RtcRefusalReason = RtcKnownRefusalReason | (string & {});
export const RtcRefusalReason: Schema.Codec<RtcRefusalReason> = Schema.String;

/** Signed and sealed like an answer, sent before any peer exists; a pairing refusal spends no code. */
export const RtcAnswerRefusal = Schema.Struct({
  ...answerFields,
  typ: Schema.Literals(["pair-answer", "answer"]),
  sdp: Schema.Literal(""),
  error: RtcRefusalReason,
});
export type RtcAnswerRefusal = typeof RtcAnswerRefusal.Type;

/** Decoded after the HPKE open, before the signature is trusted for anything. */
export const RtcSignalingPayload = Schema.Union([
  RtcPairOffer,
  RtcOffer,
  RtcPairAnswer,
  RtcAnswer,
  RtcAnswerRefusal,
]);
export type RtcSignalingPayload = typeof RtcSignalingPayload.Type;

/**
 * The fragment of `https://<web app>/pair#token=..&env=..&sig=..&kem=..&nt=..&mb=..`. The link is
 * the out-of-band channel that pins the environment's keys, so no key request ever crosses ntfy.
 * A link people copy or share leaves `token`, the one-time code, out: they type it.
 */
export const RtcCodelessPairingLinkFragment = Schema.Struct({
  env: EnvironmentId,
  sig: RtcCompressedPublicKey,
  kem: RtcCompressedPublicKey,
  nt: RtcNtfyUrl,
  mb: RtcMailboxTopic,
});
export type RtcCodelessPairingLinkFragment = typeof RtcCodelessPairingLinkFragment.Type;

export const RtcPairingLinkFragment = Schema.Struct({
  token: TrimmedNonEmptyString,
  ...RtcCodelessPairingLinkFragment.fields,
});
export type RtcPairingLinkFragment = typeof RtcPairingLinkFragment.Type;

/** Public pins a client saves for an RTC environment. Its private keys stay in IndexedDB. */
export const RtcEnvironmentPins = Schema.Struct({
  /** Absent for the desktop window's own environment, which it signals over IPC. */
  nt: Schema.optionalKey(RtcNtfyUrl),
  /** Device mailbox from the pair answer. */
  mailbox: RtcMailboxTopic,
  /** The environment's keys, pinned from the pairing link. */
  keys: RtcPublicKeys,
  clientKid: RtcKeyId,
  /** From the latest verified answer; absent: no STUN server (or saved before phase 4). */
  stun: Schema.optionalKey(RtcAnsweredStun),
  turn: Schema.optionalKey(RtcTurnCredentials),
});
export type RtcEnvironmentPins = typeof RtcEnvironmentPins.Type;

export const RtcCreatePairingLinkResult = Schema.Struct({
  pairingLinkId: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type RtcCreatePairingLinkResult = typeof RtcCreatePairingLinkResult.Type;

/** `url` carries the link's code and is shown only here: the gateway doesn't keep it. */
export const RtcCreateGuestLinkResult = Schema.Struct({
  shareId: RtcGuestShareId,
  url: TrimmedNonEmptyString,
  expiresAt: Schema.DateTimeUtc,
});
export type RtcCreateGuestLinkResult = typeof RtcCreateGuestLinkResult.Type;

export const RtcSignalingCheckId = Schema.Literals([
  "reach",
  "env-subscribe",
  "anon-publish-mailbox",
  "env-publish-reply",
  "anon-read-reply",
  "anon-read-mailbox-denied",
  "anon-publish-reply-denied",
  "body-limit",
  /** Whether ntfy keeps a message for a later reader. `ok: false` is slower, not a fault. */
  "retention",
]);
export type RtcSignalingCheckId = typeof RtcSignalingCheckId.Type;

export const RtcSignalingCheck = Schema.Struct({
  id: RtcSignalingCheckId,
  ok: Schema.Boolean,
  httpStatus: Schema.optionalKey(Schema.Int),
  /** Set when no request of its own tested this: it follows from the live subscription or another check's request. */
  derivedFrom: Schema.optionalKey(Schema.Literals(["live-subscription", "other-check"])),
});
export type RtcSignalingCheck = typeof RtcSignalingCheck.Type;

export const RtcTestSignalingResult = Schema.Struct({
  checks: ForwardCompatibleArray(RtcSignalingCheck),
});
export type RtcTestSignalingResult = typeof RtcTestSignalingResult.Type;

export const RtcSignalingFailureCategory = Schema.Literals([
  "unreachable",
  "unauthorized",
  "forbidden",
  "protocol",
  /** ntfy answered 429; which of its limits was hit, and so when it passes, isn't known. */
  "rate_limited",
  /** The environment's RTC keys could not be loaded. */
  "keys_unavailable",
]);
export type RtcSignalingFailureCategory = typeof RtcSignalingFailureCategory.Type;

export const RtcSignalingStatus = Schema.Struct({
  enabled: Schema.Boolean,
  configured: Schema.Boolean,
  /**
   * `retrying`: ntfy refuses or can't take the subscription or this environment's answers, so no
   * device can connect. `stopped`: signaling gave up until the RTC settings change. Both name the
   * `lastFailure`.
   */
  subscription: Schema.Literals(["off", "connecting", "live", "retrying", "stopped"]),
  lastFailure: Schema.optionalKey(
    Schema.Struct({
      category: RtcSignalingFailureCategory,
      httpStatus: Schema.optionalKey(Schema.Int),
    }),
  ),
  mailboxes: NonNegativeInt,
  liveChannels: NonNegativeInt,
  /**
   * The WebRTC peer process could not start, so offers are dropped whatever the subscription
   * says. Separate from `lastFailure`, which only ntfy and the keys set. Older servers omit it.
   */
  transportUnavailable: Schema.optionalKey(Schema.Boolean),
  /**
   * With `transportUnavailable`: this server's OS or architecture has no WebRTC peer build, so it
   * never clears. Older servers omit it.
   */
  transportUnsupported: Schema.optionalKey(Schema.Boolean),
  /**
   * RTC was just turned on and the WebRTC peer process has not run yet: it is being found,
   * downloaded or started, so offers are dropped until it runs. Never with `transportUnavailable`,
   * which wins. Older servers omit it.
   */
  transportStarting: Schema.optionalKey(Schema.Boolean),
});
export type RtcSignalingStatus = typeof RtcSignalingStatus.Type;

export class RtcSignalingError extends Schema.TaggedError<RtcSignalingError>()(
  "RtcSignalingError",
  {
    reason: Schema.Literals([
      "not_enabled",
      "not_configured",
      "web_app_url_missing",
      "web_app_url_invalid",
      "unavailable",
      "pairing_link_failed",
    ]),
    category: Schema.optionalKey(RtcSignalingFailureCategory),
    httpStatus: Schema.optionalKey(Schema.Int),
  },
) {
  override get message() {
    return `RTC signaling failed: ${this.reason}`;
  }
}

// HTTP over a peer's "http" data channel. The framing and its rules are in
// `@t3tools/shared/rtc/httpChannelFrames`.

/** Request head (REQ): method, path with query, headers, and whether it is a WebSocket upgrade. */
export const RtcHttpRequestHead = Schema.Struct({
  m: Schema.String.check(Schema.isPattern(/^[A-Z]{1,16}$/)),
  p: Schema.String.check(Schema.isPattern(/^\/[^\s#]*$/)),
  h: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
  ws: Schema.optionalKey(Schema.Boolean),
});
export type RtcHttpRequestHead = typeof RtcHttpRequestHead.Type;

/** Response head (RES): status and headers. A WebSocket upgrade that succeeded answers 101. */
export const RtcHttpResponseHead = Schema.Struct({
  s: Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  h: Schema.Array(Schema.Tuple([Schema.String, Schema.String])),
});
export type RtcHttpResponseHead = typeof RtcHttpResponseHead.Type;

export const RtcHttpResetCode = Schema.Literals([
  "cancel",
  "refused",
  "too_large",
  "timeout",
  "protocol",
  "internal",
]);
export type RtcHttpResetCode = typeof RtcHttpResetCode.Type;
