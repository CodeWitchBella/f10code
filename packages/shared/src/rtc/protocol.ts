// Signaling frames for end-to-end encrypted remote access. ntfy is untrusted: a payload is signed
// (ES384) over `info ‖ 0x00 ‖ payload`, then signature and payload are HPKE-sealed to the peer.
// `info` binds protocol, environment, message type and direction. WebCrypto only, so the same
// code runs in Node (also under ELECTRON_RUN_AS_NODE) and browsers.
import { Aes256Gcm, CipherSuite, DhkemP384HkdfSha384, HkdfSha384 } from "@hpke/core";
import { PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH } from "@t3tools/contracts";
import {
  RtcAnswer,
  RtcAnswerRefusal,
  RtcKeyBundle,
  RtcKeyBundleRequest,
  RtcKeyHash,
  RtcKeyId,
  RtcMailboxTopic,
  RtcOffer,
  RtcPairAnswer,
  RtcPairOffer,
  RtcPublicKeys,
  RtcReplyTopic,
  type RtcTopicPrefix,
  type RtcMessageType,
  type RtcSignalingPayload,
} from "@t3tools/contracts";
import type * as Brand from "effect/Brand";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

const RTC_PROTOCOL = "f10-rtc/v1";
/** Largest |now − iat| an opened message may have. */
const RTC_MAX_SKEW_MS = 60_000;
/** ntfy refuses larger bodies with `message-size-limit: 4K`. */
export const NTFY_MAX_BODY_BYTES = 4_079;
/** The largest frame a body of `NTFY_MAX_BODY_BYTES` base64url characters decodes to. */
const MAX_FRAME_BYTES = Math.floor((NTFY_MAX_BODY_BYTES * 3) / 4);
const RTC_MAILBOX_TOPIC_PREFIX = "f10-in-";
const RTC_REPLY_TOPIC_PREFIX = "f10-reply-";

/** Frame tags. Only the public key bundle (and its request) travels in the clear. */
const FRAME_BUNDLE = 0x00;
const FRAME_SEALED = 0x01;

const KID_LABEL = "f10-rtc-kid/v1";
const KEYS_LABEL = "f10-rtc-keys/v1";
const PSK_LABEL = "f10-rtc-psk/v1";
const PSK_ID = "f10-pairing/v1";

const SIGNATURE_BYTES = 96;
/** Encapsulated key size of the suite; swapping the KEM changes this and `suite`. */
const ENC_BYTES = 97;
const ECDSA = { name: "ECDSA", namedCurve: "P-384" } as const;
const ECDH = { name: "ECDH", namedCurve: "P-384" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-384" } as const;

const suite = new CipherSuite({
  kem: new DhkemP384HkdfSha384(),
  kdf: new HkdfSha384(),
  aead: new Aes256Gcm(),
});

const DIRECTION: Record<RtcMessageType, "c2e" | "e2c"> = {
  "pair-offer": "c2e",
  offer: "c2e",
  "pair-answer": "e2c",
  answer: "e2c",
};

export class RtcMessageError extends Schema.TaggedError<RtcMessageError>()("RtcMessageError", {
  /**
   * `unopened`: not a sealed message for this recipient, context and secret (nothing was learned).
   * The others mean the frame opened, or was a bundle, and then failed a check.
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
  readonly sig: CryptoKeyPair;
  readonly kem: CryptoKeyPair;
  readonly publicKeys: RtcPublicKeys;
  readonly kid: RtcKeyId;
}

type Bytes = Uint8Array<ArrayBuffer>;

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

const digest = (algorithm: "SHA-256" | "SHA-384", ...parts: ReadonlyArray<Uint8Array>) =>
  Effect.promise(
    async () => new Uint8Array(await crypto.subtle.digest(algorithm, concat(...parts))),
  );

export const randomId = (bytes = 16): string =>
  Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes)));

/** `rtc1:` + base64url(SHA-256("f10-rtc-kid/v1\0" ‖ signing key)). */
export const keyId = (sigPublicKey: string): Effect.Effect<RtcKeyId> =>
  Effect.map(
    digest("SHA-256", label(KID_LABEL), decodePublicKey(sigPublicKey)),
    (hash) => `rtc1:${Base64Url.encode(hash)}`,
  );

/** `kh`: base64url(SHA-256("f10-rtc-keys/v1\0" ‖ envId ‖ "\0" ‖ sig ‖ kem)). */
export const keyBundleHash = (
  environmentId: string,
  keys: RtcPublicKeys,
): Effect.Effect<RtcKeyHash> =>
  Effect.map(
    digest(
      "SHA-256",
      label(KEYS_LABEL),
      label(environmentId),
      decodePublicKey(keys.sig),
      decodePublicKey(keys.kem),
    ),
    Base64Url.encode,
  );

/** HPKE `info`: `"f10-rtc/v1\0" + environmentId + "\0" + typ + "\0" + dir`. */
export const messageInfo = (environmentId: string, typ: RtcMessageType): Bytes =>
  utf8.encode(`${RTC_PROTOCOL}\0${environmentId}\0${typ}\0${DIRECTION[typ]}`);

const PAIRING_CODE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`);

/** The issued form of a pairing code (people type `XXXX-XXXX-XXXX`), or none if it isn't one. */
export const canonicalPairingCode = (code: string): Option.Option<string> => {
  const compact = code.replace(/[\s-]/g, "").toUpperCase();
  return PAIRING_CODE.test(compact) ? Option.some(compact) : Option.none();
};

/**
 * HPKE PSK for pairing: SHA-384("f10-rtc-psk/v1\0" ‖ code), id "f10-pairing/v1". Hashing stretches
 * the length RFC 9180 asks for, not the entropy; `kh` is what keeps the code from offline guessing.
 */
export const pairingPsk = (pairingCode: string) =>
  Effect.map(digest("SHA-384", label(PSK_LABEL), utf8.encode(pairingCode)), (key) => ({
    id: utf8.encode(PSK_ID).buffer,
    key: key.buffer,
  }));

const keyEffect = <A>(operation: RtcKeyError["operation"], run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new RtcKeyError({ operation, cause }) });

const exportRaw = async (key: CryptoKey) =>
  Base64Url.encode(new Uint8Array(await crypto.subtle.exportKey("raw", key)));

const withPublicKeys = Effect.fn("RtcProtocol.withPublicKeys")(function* (
  sig: CryptoKeyPair,
  kem: CryptoKeyPair,
) {
  const publicKeys = yield* keyEffect("export", async () => ({
    sig: await exportRaw(sig.publicKey),
    kem: await exportRaw(kem.publicKey),
  }));
  return { sig, kem, publicKeys, kid: yield* keyId(publicKeys.sig) } satisfies RtcKeys;
});

/** Private keys are non-extractable unless the caller must persist them (the environment). */
export const generateRtcKeys = Effect.fn("RtcProtocol.generateRtcKeys")(function* (options?: {
  readonly extractable?: boolean;
}) {
  const extractable = options?.extractable ?? false;
  const [sig, kem] = yield* keyEffect("generate", () =>
    Promise.all([
      crypto.subtle.generateKey(ECDSA, extractable, ["sign", "verify"]),
      crypto.subtle.generateKey(ECDH, extractable, ["deriveBits"]),
    ]),
  );
  return yield* withPublicKeys(sig, kem);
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
  const jwks = yield* keyEffect("export", async () => {
    const [sig, kem] = await Promise.all([
      crypto.subtle.exportKey("jwk", keys.sig.privateKey),
      crypto.subtle.exportKey("jwk", keys.kem.privateKey),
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
  return yield* withPublicKeys(sig, kem);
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

/** @public */
export const frameKind = (frame: Uint8Array): "bundle" | "sealed" | undefined =>
  frame[0] === FRAME_BUNDLE ? "bundle" : frame[0] === FRAME_SEALED ? "sealed" : undefined;

const BundleRequestJson = Schema.fromJsonString(RtcKeyBundleRequest);
const BundleJson = Schema.fromJsonString(RtcKeyBundle);
const encodeBundleRequestJson = Schema.encodeSync(BundleRequestJson);
const encodeBundleJson = Schema.encodeSync(BundleJson);
const decodeBundleRequestJson = Schema.decodeUnknownOption(BundleRequestJson);
const decodeBundleJson = Schema.decodeUnknownOption(BundleJson);

const bundleFrame = (json: string) => concat(new Uint8Array([FRAME_BUNDLE]), utf8.encode(json));
const bundleJson = (frame: Uint8Array): Option.Option<string> => {
  if (frame[0] !== FRAME_BUNDLE) return Option.none();
  try {
    return Option.some(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(1)));
  } catch {
    return Option.none();
  }
};

/** @public */
export const encodeBundleRequest = (request: RtcKeyBundleRequest): Bytes =>
  bundleFrame(encodeBundleRequestJson(request));
export const encodeBundle = (bundle: RtcKeyBundle): Bytes => bundleFrame(encodeBundleJson(bundle));

/**
 * The reply topic of a key bundle request, or none when the frame is not a valid one.
 * @public
 */
export const decodeBundleRequest = (frame: Uint8Array): Option.Option<RtcKeyBundleRequest> =>
  Option.flatMap(bundleJson(frame), decodeBundleRequestJson);

/** Public keys a pairing seal may encrypt to: a bundle matching `kh`, or a verified pair-offer's. */
export type VerifiedRtcPublicKeys = RtcPublicKeys & Brand.Brand<"VerifiedRtcPublicKeys">;
const verified = (keys: RtcPublicKeys) => keys as VerifiedRtcPublicKeys;

/**
 * The unauthenticated bundle, only if it hashes to the pairing link's `kh`. A bundle that doesn't
 * match must be ignored, not treated as fatal, so injected junk can't win a race.
 */
export const verifyBundle = Effect.fn("RtcProtocol.verifyBundle")(function* (
  frame: Uint8Array,
  keyHash: RtcKeyHash,
): Effect.fn.Return<RtcKeyBundle & { readonly keys: VerifiedRtcPublicKeys }, RtcMessageError> {
  const bundle = yield* Effect.fromOption(Option.flatMap(bundleJson(frame), decodeBundleJson)).pipe(
    // oxlint-disable-next-line t3code/require-error-cause -- the cause is only "no such element"
    Effect.mapError(() => new RtcMessageError({ reason: "malformed" })),
  );
  if ((yield* keyBundleHash(bundle.env, bundle.keys)) !== keyHash) {
    return yield* new RtcMessageError({ reason: "keys" });
  }
  return { ...bundle, keys: verified(bundle.keys) };
});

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

const importVerifyKey = (raw: string) =>
  Effect.tryPromise({
    try: () => crypto.subtle.importKey("raw", decodePublicKey(raw), ECDSA, false, ["verify"]),
    catch: () => new RtcMessageError({ reason: "kid" }),
  });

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
  const sealed = yield* Effect.tryPromise({
    try: async () => {
      const signature = new Uint8Array(
        await crypto.subtle.sign(
          SIGN,
          sender.sig.privateKey,
          concat(info, new Uint8Array([0]), payloadBytes),
        ),
      );
      const recipientPublicKey = await crypto.subtle.importKey(
        "raw",
        decodePublicKey(input.recipient.kem),
        ECDH,
        true,
        [],
      );
      return suite.seal(
        {
          recipientPublicKey,
          info: info.buffer,
          ...(Option.isSome(psk) ? { psk: psk.value } : {}),
        },
        concat(signature, payloadBytes),
      );
    },
    catch: () => new RtcMessageError({ reason: "keys" }),
  });
  return concat(
    new Uint8Array([FRAME_SEALED]),
    new Uint8Array(sealed.enc),
    new Uint8Array(sealed.ct),
  );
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
  readonly recipient: CryptoKeyPair;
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
  const plaintext = yield* Effect.tryPromise({
    try: () =>
      suite.open(
        {
          recipientKey: input.recipient,
          enc: frame.slice(1, 1 + ENC_BYTES).buffer,
          info: info.buffer,
          ...(Option.isSome(psk) ? { psk: psk.value } : {}),
        },
        frame.slice(1 + ENC_BYTES).buffer,
      ),
    catch: () => new RtcMessageError({ reason: "unopened" }),
  });
  const plain = new Uint8Array(plaintext);
  const signature = plain.slice(0, SIGNATURE_BYTES);
  const payloadBytes = plain.slice(SIGNATURE_BYTES);
  const signed = concat(info, new Uint8Array([0]), payloadBytes);
  const verify = Effect.fn("RtcProtocol.verifySignature")(function* (signer: RtcPublicKeys) {
    const verifyKey = yield* importVerifyKey(signer.sig);
    const valid = yield* Effect.promise(() =>
      crypto.subtle.verify(SIGN, verifyKey, signature, signed).catch(() => false),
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
    return yield* new RtcMessageError({ reason: "stale" });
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
    readonly recipient: CryptoKeyPair;
  } & PairingCodeFor<T> &
    SignerFor<T>,
): Effect.Effect<RtcOpenedPayloads[T], RtcMessageError> =>
  openImpl(input) as Effect.Effect<RtcOpenedPayloads[T], RtcMessageError>;

/**
 * Remembers nonces until their message would be stale anyway. In memory by decision: a restart
 * reopens the 60 s window. When full it refuses (fails closed) rather than evicting, since evicting
 * would reopen a replay.
 */
export const makeReplayWindow = (options?: { readonly capacity?: number }) => {
  const capacity = options?.capacity ?? 10_000;
  /** In insertion order. Expiries aren't monotonic (iat may lead now), so an entry can outlive
   * its expiry by up to the skew until those ahead of it expire: that only refuses sooner. */
  const seen = new Map<string, number>();
  const prune = (now: number) => {
    for (const [nonce, expiresAt] of seen) {
      if (expiresAt >= now) return;
      seen.delete(nonce);
    }
  };
  /** Records the nonce of a message that passed `openVerified`, or fails if it was seen. */
  const accept = Effect.fn("RtcProtocol.ReplayWindow.accept")(function* (message: {
    readonly nonce: string;
    readonly iat: number;
  }) {
    const now = yield* Clock.currentTimeMillis;
    const expiresAt = seen.get(message.nonce);
    if (expiresAt !== undefined && expiresAt >= now) {
      return yield* new RtcMessageError({ reason: "replay" });
    }
    prune(now);
    if (seen.size >= capacity) {
      return yield* new RtcMessageError({ reason: "replay_window_full" });
    }
    seen.delete(message.nonce);
    seen.set(message.nonce, Math.max(now, message.iat) + RTC_MAX_SKEW_MS);
  });
  return { accept };
};
export type RtcReplayWindow = ReturnType<typeof makeReplayWindow>;
