// Signaling frames for end-to-end encrypted remote access. ntfy is untrusted: a payload is signed
// (ES384) over `info ‖ 0x00 ‖ payload`, then signature and payload are HPKE-sealed to the peer.
// `info` binds protocol, environment, message type and direction. The primitives come from
// `RtcCrypto` (WebCrypto unless a platform provides its own).
import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from "@t3tools/contracts/auth";
import {
  RtcAnswer,
  RtcAnswerRefusal,
  type RtcCompressedPublicKey,
  RtcKeyId,
  RtcMailboxTopic,
  RtcOffer,
  RtcPairAnswer,
  RtcPairOffer,
  type RtcPreviousPairing,
  RtcPublicKeys,
  RtcReplyTopic,
  type RtcTopicPrefix,
  type RtcMessageType,
  type RtcSignalingPayload,
} from "@t3tools/contracts/rtc";
import type * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { compressP384Point, decompressP384Point } from "./p384.ts";
import {
  type Bytes,
  ECDH,
  ECDSA,
  RtcCrypto,
  RtcCryptoDefect,
  type RtcCryptoService,
  type RtcPrivateKey,
  webKeyPair,
  webPublicKeys,
} from "./rtcCrypto.ts";

const RTC_PROTOCOL = "f10-rtc/v1";
/** Largest |now − iat| an opened message may have. */
const RTC_MAX_SKEW_MS = 60_000;
/** ntfy refuses larger bodies with `message-size-limit: 4K`. */
export const NTFY_MAX_BODY_BYTES = 4_079;
/** The largest frame a body of `NTFY_MAX_BODY_BYTES` base64url characters decodes to. */
const MAX_FRAME_BYTES = Math.floor((NTFY_MAX_BODY_BYTES * 3) / 4);
const RTC_MAILBOX_TOPIC_PREFIX = "f10-in-";
const RTC_REPLY_TOPIC_PREFIX = "f10-reply-";

/**
 * Every frame is sealed; the tag leaves room for another frame kind (a new KEM) without guessing
 * from the length. 0x00 was the cleartext key bundle, removed when the link began carrying the keys.
 */
const FRAME_SEALED = 0x01;

const KID_LABEL = "f10-rtc-kid/v1";
const PSK_LABEL = "f10-rtc-psk/v1";
const REPLACE_LABEL = "f10-rtc-replace/v1";
const PSK_ID = "f10-pairing/v1";

const SIGNATURE_BYTES = 96;
/** Encapsulated key size of the suite; swapping the KEM changes this and `RtcCrypto`. */
const ENC_BYTES = 97;
const AEAD_TAG_BYTES = 16;
/** The largest payload JSON (UTF-8) whose sealed frame still fits one ntfy body. */
export const MAX_PAYLOAD_BYTES = MAX_FRAME_BYTES - 1 - ENC_BYTES - AEAD_TAG_BYTES - SIGNATURE_BYTES;

const DIRECTION: Record<RtcMessageType, "c2e" | "e2c"> = {
  "pair-offer": "c2e",
  offer: "c2e",
  "pair-answer": "e2c",
  answer: "e2c",
};

export class RtcMessageError extends Schema.TaggedError<RtcMessageError>()("RtcMessageError", {
  /**
   * `unopened`: not a sealed message for this recipient, context and secret (nothing was learned).
   * The others mean the frame opened and then failed a check.
   */
  reason: Schema.Literals([
    "unopened",
    "malformed",
    "envelope",
    "kid",
    "signature",
    "stale",
    "keys",
    "replay",
    "replay_window_full",
    "oversized",
  ]),
  /** On a `stale` reply: the offer nonce it answered, so a dialer can tell a replay from skew. */
  re: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    return `RTC message rejected: ${this.reason}`;
  }
}

export class RtcKeyError extends Schema.TaggedError<RtcKeyError>()("RtcKeyError", {
  operation: Schema.Literals(["generate", "import", "export"]),
  cause: Schema.Defect(),
}) {
  override get message() {
    return `RTC key ${this.operation} failed`;
  }
}

export interface RtcKeys {
  readonly sig: RtcPrivateKey;
  readonly kem: RtcPrivateKey;
  readonly publicKeys: RtcPublicKeys;
  readonly kid: RtcKeyId;
}

/** WebCrypto keys: the environment's, and the records web keeps in IndexedDB. */
export interface WebRtcKeys extends RtcKeys {
  readonly sig: CryptoKeyPair;
  readonly kem: CryptoKeyPair;
}

const isCryptoDefect = Schema.is(RtcCryptoDefect);

/** Runs a provider call; its failures are `onError`, a misused provider a defect. */
const withCrypto = Effect.fn("RtcProtocol.withCrypto")(function* <A, E>(
  run: (provider: RtcCryptoService) => Promise<A>,
  onError: (cause: unknown) => E,
) {
  const provider = yield* RtcCrypto;
  const settled = yield* Effect.promise(() =>
    run(provider).then(
      (value): Effect.Effect<A, E> => Effect.succeed(value),
      (cause: unknown) => (isCryptoDefect(cause) ? Effect.die(cause) : Effect.fail(onError(cause))),
    ),
  );
  return yield* settled;
});

const utf8 = new TextEncoder();
const label = (text: string): Bytes => utf8.encode(`${text}\0`);

const concat = (...parts: ReadonlyArray<Uint8Array>): Bytes => {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const BASE64URL = /^[A-Za-z0-9_-]*$/;
const fromBase64Url = (value: string): Option.Option<Bytes> =>
  BASE64URL.test(value)
    ? Option.map(Result.getSuccess(Base64Url.decode(value)), (bytes) => new Uint8Array(bytes))
    : Option.none();

const decodePublicKey = (value: string): Bytes =>
  Option.getOrElse(fromBase64Url(value), () => new Uint8Array());

const digest = Effect.fn("RtcProtocol.digest")(function* (
  algorithm: "SHA-256" | "SHA-384",
  ...parts: ReadonlyArray<Uint8Array>
) {
  const provider = yield* RtcCrypto;
  return yield* Effect.promise(() => provider.digest(algorithm, concat(...parts)));
});

export const randomId = (bytes = 16): string =>
  Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes)));

/** `rtc1:` + base64url(SHA-256("f10-rtc-kid/v1\0" ‖ signing key)). */
export const keyId = (sigPublicKey: string): Effect.Effect<RtcKeyId> =>
  Effect.map(
    digest("SHA-256", label(KID_LABEL), decodePublicKey(sigPublicKey)),
    (hash) => `rtc1:${Base64Url.encode(hash)}`,
  );

/** HPKE `info`: `"f10-rtc/v1\0" + environmentId + "\0" + typ + "\0" + dir`. */
export const messageInfo = (environmentId: string, typ: RtcMessageType): Bytes =>
  utf8.encode(`${RTC_PROTOCOL}\0${environmentId}\0${typ}\0${DIRECTION[typ]}`);

/**
 * A pair-offer's `prev`: `old` signs that `newKid` replaces it on this environment, over
 * `"f10-rtc-replace/v1\0" + environmentId + "\0" + environmentKid + "\0" + newKid`. The label keeps
 * it from passing for a frame's signature, the environment's key from working on another host that
 * claims the same id, and only the holder of the new key can use it.
 */
export const replacementProof = Effect.fn("RtcProtocol.replacementProof")(function* (input: {
  readonly old: RtcKeys;
  readonly environmentId: string;
  readonly environmentKid: RtcKeyId;
  readonly newKid: RtcKeyId;
}) {
  const signature = yield* withCrypto(
    (provider) =>
      provider.sign(
        input.old.sig,
        utf8.encode(
          `${REPLACE_LABEL}\0${input.environmentId}\0${input.environmentKid}\0${input.newKid}`,
        ),
      ),
    () => new RtcMessageError({ reason: "keys" }),
  );
  return { kid: input.old.kid, sig: Base64Url.encode(signature) } satisfies RtcPreviousPairing;
});

const PAIRING_CODE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`);

/** The issued form of a pairing code (people type `XXXX-XXXX-XXXX`), or none if it isn't one. */
export const canonicalPairingCode = (code: string): Option.Option<string> => {
  const compact = code.replace(/[\s-]/g, "").toUpperCase();
  return PAIRING_CODE.test(compact) ? Option.some(compact) : Option.none();
};

/**
 * HPKE PSK for pairing: SHA-384("f10-rtc-psk/v1\0" ‖ code), id "f10-pairing/v1". Hashing stretches
 * the length RFC 9180 asks for, not the entropy. Sealing only to keys pinned from the link is what
 * keeps the code from offline guessing.
 */
export const pairingPsk = (pairingCode: string) =>
  Effect.map(digest("SHA-384", label(PSK_LABEL), utf8.encode(pairingCode)), (key) => ({
    id: utf8.encode(PSK_ID).buffer,
    key: key.buffer,
  }));

const keyEffect = <A>(operation: RtcKeyError["operation"], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new RtcKeyError({ operation, cause }) });

/** Private keys are non-extractable unless the caller must persist them (the environment). */
export const generateRtcKeys = Effect.fn("RtcProtocol.generateRtcKeys")(function* (options?: {
  readonly extractable?: boolean;
}) {
  const extractable = options?.extractable ?? false;
  const { sig, kem, publicKeys } = yield* withCrypto(
    (provider) => provider.generateKeys({ extractable }),
    (cause) => new RtcKeyError({ operation: "generate", cause }),
  );
  return { sig, kem, publicKeys, kid: yield* keyId(publicKeys.sig) } satisfies RtcKeys;
});

const PrivateJwk = Schema.Struct({
  kty: Schema.Literal("EC"),
  crv: Schema.Literal("P-384"),
  x: Schema.String,
  y: Schema.String,
  d: Schema.String,
});

/** What the environment stores in its secret store. */
export const RtcPrivateKeyJwks = Schema.Struct({ sig: PrivateJwk, kem: PrivateJwk });
export type RtcPrivateKeyJwks = typeof RtcPrivateKeyJwks.Type;
const decodePrivateKeyJwks = Schema.decodeUnknownEffect(RtcPrivateKeyJwks);

/**
 * Only works on keys generated with `extractable: true`.
 * @public
 */
export const exportRtcKeys = Effect.fn("RtcProtocol.exportRtcKeys")(function* (keys: RtcKeys) {
  // Outside the tryPromise: a native key here is a wiring defect, not an export failure.
  const pairs = yield* Effect.sync(() => [webKeyPair(keys.sig), webKeyPair(keys.kem)] as const);
  const jwks = yield* keyEffect("export", async () => {
    const [sig, kem] = await Promise.all([
      crypto.subtle.exportKey("jwk", pairs[0].privateKey),
      crypto.subtle.exportKey("jwk", pairs[1].privateKey),
    ]);
    return { sig, kem };
  });
  return yield* decodePrivateKeyJwks(jwks).pipe(
    Effect.mapError((cause) => new RtcKeyError({ operation: "export", cause })),
  );
});

const importPair = async (
  jwk: RtcPrivateKeyJwks["sig"],
  algorithm: typeof ECDSA | typeof ECDH,
): Promise<CryptoKeyPair> => {
  const { d: _d, ...publicJwk } = jwk;
  const signing = algorithm.name === "ECDSA";
  const [privateKey, publicKey] = await Promise.all([
    crypto.subtle.importKey("jwk", jwk, algorithm, false, signing ? ["sign"] : ["deriveBits"]),
    crypto.subtle.importKey("jwk", publicJwk, algorithm, true, signing ? ["verify"] : []),
  ]);
  return { privateKey, publicKey };
};

/**
 * Re-imports stored keys with non-extractable private keys.
 * @public
 */
export const importRtcKeys = Effect.fn("RtcProtocol.importRtcKeys")(function* (
  jwks: RtcPrivateKeyJwks,
) {
  const [sig, kem] = yield* keyEffect("import", () =>
    Promise.all([importPair(jwks.sig, ECDSA), importPair(jwks.kem, ECDH)]),
  );
  const publicKeys = yield* keyEffect("export", () => webPublicKeys(sig, kem));
  return { sig, kem, publicKeys, kid: yield* keyId(publicKeys.sig) } satisfies WebRtcKeys;
});

/**
 * Mailboxes the environment reads: `f10-in-<prefix>-<128 random bits>`.
 * @public
 */
export const newMailboxTopic = (prefix: RtcTopicPrefix): RtcMailboxTopic =>
  `${RTC_MAILBOX_TOPIC_PREFIX}${prefix}-${randomId()}`;
/** @public */
export const newReplyTopic = (): RtcReplyTopic => `${RTC_REPLY_TOPIC_PREFIX}${randomId()}`;

/** ntfy bodies are base64url text: non-UTF-8 bodies would turn into attachments, which are off. */
export const encodeFrameBody = (frame: Uint8Array): Effect.Effect<string, RtcMessageError> => {
  const body = Base64Url.encode(frame);
  return body.length > NTFY_MAX_BODY_BYTES
    ? Effect.fail(new RtcMessageError({ reason: "oversized" }))
    : Effect.succeed(body);
};
/** @public */
export const decodeFrameBody = (body: string): Option.Option<Bytes> =>
  body.length > NTFY_MAX_BODY_BYTES
    ? Option.none()
    : Option.filter(fromBase64Url(body), (frame) => frame.length > 0);

/** Public keys a pairing seal may encrypt to: pinned from the link, or a verified pair-offer's. */
export type VerifiedRtcPublicKeys = RtcPublicKeys & Brand.Brand<"VerifiedRtcPublicKeys">;
const verified = (keys: RtcPublicKeys) => keys as VerifiedRtcPublicKeys;

/** A raw (uncompressed) public key in the compressed form a pairing link carries. */
export const compressPublicKey = (key: string): Option.Option<RtcCompressedPublicKey> =>
  Option.map(Option.flatMap(fromBase64Url(key), compressP384Point), Base64Url.encode);

/**
 * The environment's keys from a pairing link, decompressed. The link arrives out of band (QR code
 * or a pasted link), which is what makes them pinned: none unless both are points on the curve.
 */
export const pinnedKeysFromLink = (link: {
  readonly sig: RtcCompressedPublicKey;
  readonly kem: RtcCompressedPublicKey;
}): Option.Option<VerifiedRtcPublicKeys> => {
  const raw = (key: string) =>
    Option.map(Option.flatMap(fromBase64Url(key), decompressP384Point), Base64Url.encode);
  return Option.map(Option.all({ sig: raw(link.sig), kem: raw(link.kem) }), verified);
};

const PAIRING_TYPES: ReadonlySet<RtcMessageType> = new Set(["pair-offer", "pair-answer"]);

/** Pairing messages need the code; the others must not be sealed with one. */
type PairingCodeFor<T extends RtcMessageType> = T extends "pair-offer" | "pair-answer"
  ? { readonly pairingCode: string }
  : { readonly pairingCode?: never };

/** Pairing seals encrypt only to verified keys; the rest to keys pinned or stored at pairing. */
type RecipientFor<T extends RtcMessageType> = T extends "pair-offer" | "pair-answer"
  ? { readonly recipient: VerifiedRtcPublicKeys }
  : { readonly recipient: RtcPublicKeys };

const pskFor = (typ: RtcMessageType, pairingCode: string | undefined) =>
  PAIRING_TYPES.has(typ) !== (pairingCode !== undefined)
    ? Effect.fail(new RtcMessageError({ reason: "malformed" }))
    : pairingCode === undefined
      ? Effect.succeedNone
      : Effect.asSome(pairingPsk(pairingCode));

export interface RtcOpenedPayloads {
  readonly "pair-offer": RtcPairOffer & { readonly keys: VerifiedRtcPublicKeys };
  readonly offer: RtcOffer;
  readonly "pair-answer": RtcPairAnswer | (RtcAnswerRefusal & { readonly typ: "pair-answer" });
  readonly answer: RtcAnswer | (RtcAnswerRefusal & { readonly typ: "answer" });
}

const payloadJson = {
  "pair-offer": Schema.fromJsonString(RtcPairOffer),
  offer: Schema.fromJsonString(RtcOffer),
  "pair-answer": Schema.fromJsonString(Schema.Union([RtcPairAnswer, RtcAnswerRefusal])),
  answer: Schema.fromJsonString(Schema.Union([RtcAnswer, RtcAnswerRefusal])),
};
type PayloadCodec = Schema.Codec<RtcSignalingPayload, string>;
const payloadCodecs = payloadJson as unknown as Record<RtcMessageType, PayloadCodec>;
const encodePayload = Object.fromEntries(
  Object.entries(payloadCodecs).map(([typ, codec]) => [typ, Schema.encodeEffect(codec)]),
) as Record<
  RtcMessageType,
  (payload: RtcSignalingPayload) => Effect.Effect<string, Schema.SchemaError>
>;
const decodePayload = Object.fromEntries(
  Object.entries(payloadCodecs).map(([typ, codec]) => [typ, Schema.decodeEffect(codec)]),
) as Record<
  RtcMessageType,
  (json: string) => Effect.Effect<RtcSignalingPayload, Schema.SchemaError>
>;

const sealImpl = Effect.fn("RtcProtocol.sealMessage")(function* (input: {
  readonly payload: RtcSignalingPayload;
  readonly sender: RtcKeys;
  readonly recipient: RtcPublicKeys;
  readonly pairingCode?: string | undefined;
}) {
  const { payload, sender } = input;
  if (payload.kid !== sender.kid) return yield* new RtcMessageError({ reason: "kid" });
  const json = yield* encodePayload[payload.typ](payload).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- schema issues quote payload contents (SDP), which must not reach logs
    Effect.mapError(() => new RtcMessageError({ reason: "malformed" })),
  );
  const info = messageInfo(payload.env, payload.typ);
  const payloadBytes = utf8.encode(json);
  const psk = yield* pskFor(payload.typ, input.pairingCode);
  const sealed = yield* withCrypto(
    async (provider) => {
      const signature = await provider.sign(
        sender.sig,
        concat(info, new Uint8Array([0]), payloadBytes),
      );
      return provider.seal({
        recipientKem: decodePublicKey(input.recipient.kem),
        info,
        psk: Option.getOrUndefined(psk),
        plaintext: concat(signature, payloadBytes),
      });
    },
    () => new RtcMessageError({ reason: "keys" }),
  );
  return concat(new Uint8Array([FRAME_SEALED]), sealed.enc, sealed.ct);
});

/**
 * Signs `payload` with the sender's key and seals it to the recipient's KEM key. Pairing messages
 * use HPKE PSK mode with the pairing code; everything else uses base mode.
 */
export const sealMessage = <T extends RtcMessageType>(
  input: {
    readonly payload: (T extends "pair-offer" ? RtcPairOffer : RtcOpenedPayloads[T]) & {
      readonly typ: T;
    };
    readonly sender: RtcKeys;
  } & RecipientFor<T> &
    PairingCodeFor<T>,
): Effect.Effect<Bytes, RtcMessageError> => sealImpl(input);

/** Who signed: pinned keys, or (pair-offer only) the keys the offer carries. */
type SignerFor<T extends RtcMessageType> = T extends "pair-offer"
  ? { readonly signer?: never }
  : {
      /**
       * The peer's keys: the environment's pinned keys for answers, the client's keys stored at
       * pairing for reconnect offers.
       */
      readonly signer: RtcPublicKeys;
    };

const openImpl = Effect.fn("RtcProtocol.openVerified")(function* (input: {
  readonly frame: Uint8Array;
  readonly environmentId: string;
  readonly typ: RtcMessageType;
  readonly recipient: RtcPrivateKey;
  readonly pairingCode?: string | undefined;
  readonly signer?: RtcPublicKeys | undefined;
}) {
  const { frame, environmentId, typ } = input;
  if (frame.length > MAX_FRAME_BYTES) return yield* new RtcMessageError({ reason: "oversized" });
  if (frame[0] !== FRAME_SEALED || frame.length <= 1 + ENC_BYTES + SIGNATURE_BYTES) {
    return yield* new RtcMessageError({ reason: "unopened" });
  }
  const info = messageInfo(environmentId, typ);
  const psk = yield* pskFor(typ, input.pairingCode);
  const plain = yield* withCrypto(
    (provider) =>
      provider.open({
        key: input.recipient,
        enc: frame.slice(1, 1 + ENC_BYTES),
        info,
        psk: Option.getOrUndefined(psk),
        ct: frame.slice(1 + ENC_BYTES),
      }),
    () => new RtcMessageError({ reason: "unopened" }),
  );
  const signature = plain.slice(0, SIGNATURE_BYTES);
  const payloadBytes = plain.slice(SIGNATURE_BYTES);
  const signed = concat(info, new Uint8Array([0]), payloadBytes);
  const verify = Effect.fn("RtcProtocol.verifySignature")(function* (signer: RtcPublicKeys) {
    const valid = yield* withCrypto(
      (provider) => provider.verify(decodePublicKey(signer.sig), signature, signed),
      () => new RtcMessageError({ reason: "kid" }),
    );
    if (!valid) return yield* new RtcMessageError({ reason: "signature" });
  });

  // A known signer is checked before parsing anything; only a pair-offer carries its own keys.
  if (typ !== "pair-offer") {
    if (input.signer === undefined) return yield* new RtcMessageError({ reason: "kid" });
    yield* verify(input.signer);
  }

  const json = yield* Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(payloadBytes),
    catch: () => new RtcMessageError({ reason: "malformed" }),
  });
  const payload = yield* decodePayload[typ](json).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- schema issues quote payload contents (SDP), which must not reach logs
    Effect.mapError(() => new RtcMessageError({ reason: "malformed" })),
  );
  if (payload.typ !== typ || payload.env !== environmentId) {
    return yield* new RtcMessageError({ reason: "envelope" });
  }

  const signer = payload.typ === "pair-offer" ? payload.keys : input.signer!;
  if (payload.kid !== (yield* keyId(signer.sig))) {
    return yield* new RtcMessageError({ reason: "kid" });
  }
  if (payload.typ === "pair-offer") yield* verify(signer);

  const now = yield* Clock.currentTimeMillis;
  if (Math.abs(now - payload.iat) > RTC_MAX_SKEW_MS) {
    return yield* new RtcMessageError({
      reason: "stale",
      ...("re" in payload ? { re: payload.re } : {}),
    });
  }
  if (
    payload.typ === "pair-answer" &&
    "keys" in payload &&
    (payload.keys.sig !== signer.sig || payload.keys.kem !== signer.kem)
  ) {
    return yield* new RtcMessageError({ reason: "keys" });
  }
  return payload.typ === "pair-offer" ? { ...payload, keys: verified(payload.keys) } : payload;
});

/**
 * Checks, in order: size; opens under this environment, type, direction (and pairing code); a known
 * signer's signature, before parsing; decode; `typ`/`env`; `kid`; a pair-offer's own signature;
 * |now − iat| ≤ 60 s; a pair-answer carries the pinned keys. Replay and `re` are the caller's.
 */
export const openVerified = <T extends RtcMessageType>(
  input: {
    readonly frame: Uint8Array;
    readonly environmentId: string;
    readonly typ: T;
    readonly recipient: RtcPrivateKey;
  } & PairingCodeFor<T> &
    SignerFor<T>,
): Effect.Effect<RtcOpenedPayloads[T], RtcMessageError> =>
  openImpl(input) as Effect.Effect<RtcOpenedPayloads[T], RtcMessageError>;

/**
 * Remembers nonces until their message would be stale anyway. In memory by decision: a restart
 * reopens the 60 s window. When full it refuses (fails closed) rather than evicting, since evicting
 * would reopen a replay. Each signer (`kid`) gets at most `perKid` of it, so one paired or revoked
 * device can't fill it for the others.
 */
export const makeReplayWindow = (options?: {
  readonly capacity?: number;
  readonly perKid?: number;
}) => {
  const capacity = options?.capacity ?? 10_000;
  const perKid = options?.perKid ?? 64;
  /** In insertion order. Expiries aren't monotonic (iat may lead now), so an entry can outlive
   * its expiry by up to the skew until those ahead of it expire: that only refuses sooner. */
  const seen = new Map<string, { readonly expiresAt: number; readonly kid: string }>();
  const countByKid = new Map<string, number>();
  const forget = (nonce: string) => {
    const entry = seen.get(nonce);
    if (entry === undefined) return;
    seen.delete(nonce);
    const count = (countByKid.get(entry.kid) ?? 1) - 1;
    if (count <= 0) countByKid.delete(entry.kid);
    else countByKid.set(entry.kid, count);
  };
  const prune = (now: number) => {
    for (const [nonce, { expiresAt }] of seen) {
      if (expiresAt >= now) return;
      forget(nonce);
    }
  };
  /** Records the nonce of a message that passed `openVerified`, or fails if it was seen. */
  const accept = Effect.fn("RtcProtocol.ReplayWindow.accept")(function* (message: {
    readonly kid: string;
    readonly nonce: string;
    readonly iat: number;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const entry = seen.get(message.nonce);
    if (entry !== undefined && entry.expiresAt >= now) {
      return yield* new RtcMessageError({ reason: "replay" });
    }
    prune(now);
    forget(message.nonce);
    const mine = countByKid.get(message.kid) ?? 0;
    if (seen.size >= capacity || mine >= perKid) {
      return yield* new RtcMessageError({ reason: "replay_window_full" });
    }
    seen.set(message.nonce, {
      expiresAt: Math.max(now, message.iat) + RTC_MAX_SKEW_MS,
      kid: message.kid,
    });
    countByKid.set(message.kid, mine + 1);
  });
  return { accept };
};
export type RtcReplayWindow = ReturnType<typeof makeReplayWindow>;
