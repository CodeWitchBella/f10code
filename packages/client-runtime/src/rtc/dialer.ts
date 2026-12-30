// Dials an environment over WebRTC, signaled through its untrusted ntfy server (or, for the
// desktop's own environment, a transport within this machine). Every frame the client acts on is
// checked first (`@t3tools/shared/rtc/protocol`); frames that fail are ignored
// rather than fatal, so injected junk can't abort a dial, and are reported when the dial times out.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isRtcStunUrl,
  RTC_DEVICE_LABEL_MAX_LENGTH,
  type RtcEnvironmentPins,
  type RtcAnswer,
  type RtcAnswerRefusal,
  type RtcMailboxTopic,
  RtcNtfyUrl as RtcNtfyUrlSchema,
  type RtcNtfyUrl,
  RtcPairingLinkFragment as RtcPairingLinkFragmentSchema,
  type RtcPairingLinkFragment,
  type RtcPairAnswer,
  type RtcPreviousPairing,
  type RtcPublicKeys,
  type RtcReplyTopic,
  RtcServerInfo,
  RtcSignalingFailureCategory,
  withoutHiddenCharacters,
} from "@t3tools/contracts/rtc";
import { DataChannelWebSocket, type DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  type NtfyMailboxConfig,
  type NtfyMailboxError,
  publish,
  subscribe,
} from "@t3tools/shared/rtc/ntfyMailbox";
import type { RtcPairingLinkParse } from "@t3tools/shared/rtc/pairingLink";
import {
  canonicalPairingCode,
  decodeFrameBody,
  encodeFrameBody,
  generateRtcKeys,
  newReplyTopic,
  openVerified,
  pinnedKeysFromLink,
  randomId,
  keyId,
  replacementProof,
  RtcMessageError,
  type RtcKeys,
  sealMessage,
  type VerifiedRtcPublicKeys,
} from "@t3tools/shared/rtc/protocol";
import { fitSdp, sdpFingerprints } from "@t3tools/shared/rtc/sdp";
import { clampLength } from "@t3tools/shared/String";
import * as Clock from "effect/Clock";
import type * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Filter from "effect/Filter";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";

import { RtcDialGate, type RtcPeer, type RtcPeerConfig, RtcPeerFactory } from "./peer.ts";

/** Spec: a client waits this long for a valid reply before reporting what it saw. */
const REPLY_TIMEOUT = Duration.seconds(15);
/** ICE, DTLS and the channel opening, after the answer is applied. */
const CONNECT_TIMEOUT = Duration.seconds(15);
/**
 * Measured from ICE connecting: a DTLS handshake still unfinished. The environment speaks DTLS 1.3
 * only, and a browser without it never completes one; a lossy path can take this long too.
 */
const DTLS_STALL_TIMEOUT = Duration.seconds(5);
/**
 * Long enough for the dial to fail with its own reason first: ntfy's open (≤ 15 s), the publish
 * (≤ 10 s), the reply window and the connect window.
 */
export const RTC_SOCKET_OPEN_TIMEOUT = Duration.seconds(60);

export class RtcDialError extends Schema.TaggedError<RtcDialError>()("RtcDialError", {
  reason: Schema.Literals([
    "signaling_unavailable",
    /** Nothing arrived on the reply topic in time. */
    "no_answer",
    /** Only frames that failed verification arrived in time. */
    "unverified_answers",
    /** The environment signed a refusal; `refusal` says why. */
    "refused",
    "peer_failed",
    /** The DTLS peer's certificate is not the one the signed answer named. */
    "certificate_mismatch",
    /** The platform has `getRemoteCertificates` but it reported no certificate. */
    "certificate_unavailable",
    "unsupported",
    "offer_too_large",
    /** ICE connected but DTLS didn't finish in time: a lossy path, or a browser without DTLS 1.3. */
    "dtls_stalled",
  ]),
  /** `pairing`: the answer to a pair-offer, which only arrives while the link is valid. */
  stage: Schema.optionalKey(Schema.Literals(["pairing", "answer"])),
  rejected: Schema.optionalKey(Schema.Int),
  /**
   * A rejected answer replied to this dial's offer but was signed outside the time window: one of
   * the clocks is off. Old answers to other offers are replays, which say nothing about the clock.
   */
  stale: Schema.optionalKey(Schema.Boolean),
  refusal: Schema.optionalKey(Schema.String),
  srv: Schema.optionalKey(RtcServerInfo),
  category: Schema.optionalKey(RtcSignalingFailureCategory),
  httpStatus: Schema.optionalKey(Schema.Int),
  /** `peer_failed` on a dial that used no STUN server, so only host candidates were tried. */
  withoutStun: Schema.optionalKey(Schema.Literal(true)),
  /** `dtls_stalled` on the route's previous dial too, so a lossy path is unlikely. */
  repeated: Schema.optionalKey(Schema.Literal(true)),
}) {
  override get message() {
    return `RTC dial failed: ${this.reason}`;
  }
}

const isRtcMessageError = Schema.is(RtcMessageError);

const signalingError = (error: NtfyMailboxError) =>
  new RtcDialError({
    reason: "signaling_unavailable",
    category: error.category,
    ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
  });

const offerError = (error: RtcMessageError | NtfyMailboxError) =>
  error._tag === "NtfyMailboxError"
    ? signalingError(error)
    : // Oversized after candidate filtering, or a payload the schema refused (a long query).
      new RtcDialError({ reason: "offer_too_large" });

const peerFailed = () => new RtcDialError({ reason: "peer_failed" });

/**
 * How a dial's sealed offer reaches the environment and its sealed replies come back. Frames are
 * opened and checked by the dialer either way; a transport only carries them.
 */
export interface RtcSignalingTransport {
  /**
   * Sends `frame` to `topic` and streams the frames that come back for `reply`, listening before
   * the frame leaves.
   */
  readonly exchange: (input: {
    readonly frame: Uint8Array;
    readonly topic: RtcMailboxTopic;
    readonly reply: RtcReplyTopic;
  }) => Effect.Effect<
    Stream.Stream<Uint8Array, RtcDialError>,
    RtcDialError,
    Scope.Scope | HttpClient.HttpClient
  >;
  /** Both peers are on this machine: loopback candidates are kept, and only they work. */
  readonly local: boolean;
}

/** Signaling through the environment's ntfy server. */
const ntfySignaling = (config: NtfyMailboxConfig): RtcSignalingTransport => ({
  local: false,
  exchange: Effect.fnUntraced(function* (input) {
    const frames = yield* subscribe(config, [input.reply]).pipe(Effect.mapError(signalingError));
    // Sent once: an environment that starts reading within the reply window (it is starting, or
    // the pairing link is new) finds the kept offer. On a server that keeps nothing it is missed
    // then, and the next dial reaches it.
    yield* publish(config, input.topic, input.frame, { keep: true }).pipe(
      Effect.mapError(offerError),
    );
    return frames.pipe(
      Stream.map((frame) => frame.frame),
      Stream.mapError(signalingError),
    );
  }),
});

/**
 * Signaling within this machine: `signal` hands the frame (a base64url body, as on ntfy) to the
 * environment's gateway and resolves with its reply, or null when it dropped the offer or gave
 * no answer in time. Rejects when the transport itself failed.
 */
export const localSignaling = (
  signal: (topic: RtcMailboxTopic, body: string) => Promise<string | null>,
): RtcSignalingTransport => ({
  local: true,
  exchange: (input) =>
    encodeFrameBody(input.frame).pipe(
      Effect.mapError(offerError),
      Effect.map((body) =>
        Stream.fromEffect(
          Effect.tryPromise({
            try: () => signal(input.topic, body),
            catch: () =>
              new RtcDialError({ reason: "signaling_unavailable", category: "unreachable" }),
          }),
        ).pipe(
          Stream.flatMap((reply) =>
            reply === null
              ? Stream.empty
              : // An undecodable body counts as a reply that failed verification.
                Stream.succeed(Option.getOrElse(decodeFrameBody(reply), () => new Uint8Array())),
          ),
        ),
      ),
    ),
});

const tryPeer = <A>(run: () => Promise<A>) => Effect.tryPromise({ try: run, catch: peerFailed });

/**
 * The first frame `accept` takes within the reply window. Frames it rejects with an
 * `RtcMessageError` are counted and skipped, ones it has no use for (undefined) only skipped; any
 * other failure ends the wait.
 */
const firstAccepted = Effect.fn("RtcDialer.firstAccepted")(function* <A, E>(
  frames: Stream.Stream<Uint8Array, RtcDialError>,
  accept: (frame: Uint8Array) => Effect.Effect<A | undefined, RtcMessageError | E>,
  stage: "pairing" | "answer",
) {
  let rejected = 0;
  let stale = false;
  const found = yield* frames.pipe(
    Stream.mapEffect((frame) =>
      accept(frame).pipe(
        Effect.map(Option.fromUndefinedOr),
        Effect.catchIf(isRtcMessageError, (error) => {
          rejected += 1;
          if (error.reason === "stale") stale = true;
          return Effect.logDebug("Ignored an RTC reply that failed verification.", {
            stage,
            reason: error.reason,
          }).pipe(Effect.as(Option.none<A>()));
        }),
      ),
    ),
    Stream.filterMap(Filter.fromPredicateOption((accepted: Option.Option<A>) => accepted)),
    Stream.runHead,
    Effect.timeoutOption(REPLY_TIMEOUT),
  );
  const value = Option.flatten(found);
  if (Option.isSome(value)) return value.value;
  return yield* new RtcDialError(
    rejected === 0
      ? { reason: "no_answer", stage }
      : { reason: "unverified_answers", stage, rejected, stale },
  );
});

const fingerprint = async (der: ArrayBuffer) => {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", der));
  return `sha-256 ${Array.from(hash, (byte) => byte.toString(16).padStart(2, "0").toUpperCase()).join(":")}`;
};

/**
 * Browsers already enforce the signed SDP fingerprint in DTLS; where they can report the
 * certificate, this keeps the connection from resting on that alone.
 */
const verifyCertificate = Effect.fn("RtcDialer.verifyCertificate")(function* (
  peer: RtcPeer,
  answerSdp: string,
) {
  const certificates = peer.remoteCertificates();
  if (certificates === "unsupported") return;
  if (certificates.length === 0) {
    return yield* new RtcDialError({ reason: "certificate_unavailable" });
  }
  const live = yield* Effect.forEach(certificates, (der) => Effect.promise(() => fingerprint(der)));
  const signed = sdpFingerprints(answerSdp);
  if (!live.every((value) => signed.includes(value))) {
    return yield* new RtcDialError({ reason: "certificate_mismatch" });
  }
});

const awaitOpen = Effect.fn("RtcDialer.awaitOpen")(function* (peer: RtcPeer) {
  let iceConnectedAt: number | undefined;
  // A handshake that had less than the stall window may only be slow (lost flights, a restart).
  const stalledFor = (now: number) =>
    iceConnectedAt !== undefined &&
    now - iceConnectedAt >= Duration.toMillis(DTLS_STALL_TIMEOUT) &&
    peer.dtlsConnected?.() === false;
  const failure = Effect.map(Clock.currentTimeMillis, (now) =>
    stalledFor(now) ? new RtcDialError({ reason: "dtls_stalled" }) : peerFailed(),
  );
  const opened = Effect.callback<void, RtcDialError>((resume) => {
    const { channel } = peer;
    if (channel.readyState === "open") return resume(Effect.void);
    channel.addEventListener("open", () => resume(Effect.void));
    channel.addEventListener("close", () => resume(Effect.fail(peerFailed())));
    peer.onFailed(() => resume(Effect.fail(peerFailed())));
  });
  // Never resumes where the platform can't report ICE.
  const dtlsStall = Effect.callback<void>((resume) => {
    peer.onIceConnected?.(() => resume(Effect.void));
  }).pipe(
    Effect.andThen(Clock.currentTimeMillis),
    Effect.map((now) => {
      iceConnectedAt = now;
    }),
    Effect.andThen(Effect.sleep(DTLS_STALL_TIMEOUT)),
    // Not `stalledFor`: a timer can end a millisecond early by the wall clock.
    Effect.andThen(
      Effect.suspend(() =>
        peer.dtlsConnected?.() === false
          ? Effect.fail(new RtcDialError({ reason: "dtls_stalled" }))
          : Effect.never,
      ),
    ),
  );
  return yield* Effect.raceFirst(opened, dtlsStall).pipe(
    Effect.timeoutOrElse({ duration: CONNECT_TIMEOUT, orElse: () => Effect.flip(failure) }),
  );
});

/**
 * Holds channel messages until something listens for them, so nothing the environment sends
 * between the channel opening and the socket attaching (after the certificate check) is lost.
 */
const holdMessages = (channel: DataChannelLike): DataChannelLike => {
  let held: Array<unknown> | undefined = [];
  channel.addEventListener("message", (event) => held?.push(event));
  return {
    get readyState() {
      return channel.readyState;
    },
    get bufferedAmount() {
      return channel.bufferedAmount;
    },
    get bufferedAmountLowThreshold() {
      return channel.bufferedAmountLowThreshold;
    },
    set bufferedAmountLowThreshold(value) {
      channel.bufferedAmountLowThreshold = value;
    },
    send: (data) => channel.send(data),
    close: () => channel.close(),
    addEventListener: (type, listener) => {
      channel.addEventListener(type, listener);
      if (type !== "message" || held === undefined) return;
      const replay = held;
      held = undefined;
      for (const event of replay) listener(event);
    },
  };
};

type ExchangeMode =
  | {
      readonly _tag: "pair";
      readonly pairingCode: string;
      readonly recipient: VerifiedRtcPublicKeys;
      readonly label?: string | undefined;
      readonly prev?: RtcPreviousPairing | undefined;
    }
  | { readonly _tag: "reconnect"; readonly recipient: RtcPublicKeys };

const openAnswer = (
  mode: ExchangeMode,
  frame: Uint8Array,
  environmentId: EnvironmentId,
  keys: RtcKeys,
): Effect.Effect<RtcPairAnswer | RtcAnswer | RtcAnswerRefusal, RtcMessageError> =>
  mode._tag === "pair"
    ? openVerified({
        frame,
        environmentId,
        typ: "pair-answer",
        recipient: keys.kem,
        pairingCode: mode.pairingCode,
        signer: mode.recipient,
      })
    : openVerified({
        frame,
        environmentId,
        typ: "answer",
        recipient: keys.kem,
        signer: mode.recipient,
      });

interface MailboxDials {
  readonly reply: RtcReplyTopic;
  /** Nonces of the latest offers, oldest first. */
  readonly offers: Array<string>;
}

/** More than can still be answered: the environment answers only offers of the last seconds. */
const REMEMBERED_OFFERS = 16;

/**
 * This process's reconnect dials by mailbox. They share one reply topic, because ntfy keeps each
 * new one for hours and limits how many an address, and the whole server, may have. So an answer to
 * an earlier dial can arrive during a later one, and its nonce tells it from a replay.
 */
const dialsByMailbox = new Map<RtcMailboxTopic, MailboxDials>();

const dialsOf = (mailbox: RtcMailboxTopic): MailboxDials => {
  const known = dialsByMailbox.get(mailbox);
  if (known !== undefined) return known;
  const dials = { reply: newReplyTopic(), offers: [] };
  dialsByMailbox.set(mailbox, dials);
  return dials;
};

/** Drops what this process remembers of dialing an environment that was removed. */
export const forgetDials = (environmentId: EnvironmentId, mailbox: RtcMailboxTopic) => {
  dialsByMailbox.delete(mailbox);
  dtlsStalls.delete(environmentId);
};

/** One offer and its verified answer. The caller owns the peer. */
const negotiate = Effect.fn("RtcDialer.negotiate")(function* (input: {
  readonly environmentId: EnvironmentId;
  readonly signaling: RtcSignalingTransport;
  readonly mailbox: RtcMailboxTopic;
  readonly keys: RtcKeys;
  readonly query: string;
  readonly mode: ExchangeMode;
  readonly peer: RtcPeer;
}) {
  const { environmentId, keys, mode, peer, signaling } = input;
  const sdp = yield* tryPeer(() => peer.createOffer());
  // Each pairing has keys of its own, so answers to one mean nothing to the next.
  const { reply, offers }: MailboxDials =
    mode._tag === "pair" ? { reply: newReplyTopic(), offers: [] } : dialsOf(input.mailbox);
  const candidates = { allowLoopback: signaling.local };
  const answer = yield* Effect.scoped(
    Effect.gen(function* () {
      const nonce = randomId();
      const isLate = (re: string | undefined) =>
        re !== undefined && re !== nonce && offers.includes(re);
      offers.push(nonce);
      if (offers.length > REMEMBERED_OFFERS) offers.shift();
      const base = {
        v: 1 as const,
        env: environmentId,
        kid: keys.kid,
        iat: yield* Clock.currentTimeMillis,
        nonce,
        sdp,
        reply,
        query: input.query,
      };
      const frame = yield* (
        mode._tag === "pair"
          ? sealMessage({
              payload: fitSdp(
                {
                  ...base,
                  typ: "pair-offer",
                  keys: keys.publicKeys,
                  ...(mode.label === undefined ? {} : { label: mode.label }),
                  ...(mode.prev === undefined ? {} : { prev: mode.prev }),
                },
                candidates,
              ),
              sender: keys,
              recipient: mode.recipient,
              pairingCode: mode.pairingCode,
            })
          : sealMessage({
              payload: fitSdp({ ...base, typ: "offer" }, candidates),
              sender: keys,
              recipient: mode.recipient,
            })
      ).pipe(Effect.mapError(offerError));
      const frames = yield* signaling.exchange({
        frame,
        topic: input.mailbox,
        reply,
      });
      return yield* firstAccepted(
        frames,
        Effect.fnUntraced(function* (frame) {
          const payload = yield* openAnswer(mode, frame, environmentId, keys).pipe(
            Effect.catchIf(
              (error) => error.reason === "stale" && error.re !== nonce,
              (error) =>
                isLate(error.re)
                  ? Effect.undefined
                  : Effect.fail(new RtcMessageError({ reason: "replay" })),
            ),
          );
          // This process gave up on that offer; the answer was only slow.
          if (payload === undefined || isLate(payload.re)) return undefined;
          // A signed answer to an offer it never sent: replayed.
          if (payload.re !== nonce) return yield* new RtcMessageError({ reason: "replay" });
          if ("error" in payload) {
            return yield* new RtcDialError({
              reason: "refused",
              refusal: payload.error,
              srv: payload.srv,
            });
          }
          return payload;
        }),
        mode._tag === "pair" ? "pairing" : "answer",
      );
    }),
  );
  return answer;
});

/** Applies a verified answer, then waits for a verified, open channel. */
const connect = Effect.fn("RtcDialer.connect")(function* (peer: RtcPeer, answerSdp: string) {
  yield* tryPeer(() => peer.acceptAnswer(answerSdp));
  yield* awaitOpen(peer);
  yield* verifyCertificate(peer, answerSdp);
});

/** A saved or answered STUN URL the platform may use; anything else means none. */
const usableStun = (stun: string | undefined) =>
  stun !== undefined && isRtcStunUrl(stun) ? stun : undefined;

const createPeer = Effect.fn("RtcDialer.createPeer")(function* (config: RtcPeerConfig) {
  const factory = yield* RtcPeerFactory;
  return yield* Effect.try({ try: () => factory.create(config), catch: peerFailed });
});

/** Runs `use` with a fresh peer, closing it when `use` fails or is interrupted. */
const withPeer = <A, E, R>(config: RtcPeerConfig, use: (peer: RtcPeer) => Effect.Effect<A, E, R>) =>
  Effect.flatMap(createPeer(config), (peer) =>
    use(peer).pipe(Effect.onError(() => Effect.sync(peer.close))),
  );

export interface RtcDialInput {
  readonly environmentId: EnvironmentId;
  readonly pins: RtcEnvironmentPins;
  /** Defaults to the pins' ntfy server. */
  readonly signaling?: RtcSignalingTransport | undefined;
  readonly keys: RtcKeys;
  /** The `/ws` query string, without `?`. */
  readonly query: string;
  /** Dials as the browser of a guest link, with a guest's peer. */
  readonly guest?: true | undefined;
  /** Saves the STUN server a verified answer named, when it differs from the pins'. */
  readonly saveStun?: (stun: string | undefined) => Effect.Effect<void>;
  /** Told of every failed socket dial, after the dial gave up. */
  readonly onDialError?: (error: RtcDialError) => void;
}

const defaultSignaling = (nt: string | undefined) =>
  nt === undefined
    ? Effect.fail(new RtcDialError({ reason: "unsupported" }))
    : Effect.succeed(ntfySignaling({ baseUrl: nt }));

/**
 * `dtls_stalled` dials in a row per environment. One stall is often a lossy path; only a repeat
 * suggests a browser without DTLS 1.3. Any other outcome clears it.
 */
const dtlsStalls = new Map<EnvironmentId, number>();

const countDtlsStalls = (environmentId: EnvironmentId, error: RtcDialError) => {
  if (error.reason !== "dtls_stalled") {
    dtlsStalls.delete(environmentId);
    return error;
  }
  const stalls = (dtlsStalls.get(environmentId) ?? 0) + 1;
  dtlsStalls.set(environmentId, stalls);
  return stalls < 2 ? error : new RtcDialError({ reason: "dtls_stalled", repeated: true });
};

/**
 * Reconnects to a paired environment through its device mailbox; the caller closes the peer.
 * An answer naming another STUN server than the offer was gathered with closes that attempt at
 * once and dials again, once, with the answer's: its candidates would miss the srflx ones the
 * environment expects, and a fresh dial needs no new message type (no ICE restart).
 */
export const dial = Effect.fn("RtcDialer.dial")(function* (input: RtcDialInput) {
  let peer: RtcPeer | undefined;
  const dtls13 = (yield* RtcPeerFactory).dtls13 === true;
  const signaling = input.signaling ?? (yield* defaultSignaling(input.pins.nt));
  // Both ends are on this machine and use loopback only: a STUN server adds nothing.
  const usable = (stun: string | undefined) => (signaling.local ? undefined : usableStun(stun));
  const attempt = Effect.fnUntraced(function* (stun: string | undefined) {
    peer?.close();
    peer = yield* createPeer({ stun, guest: input.guest });
    return yield* negotiate({
      environmentId: input.environmentId,
      signaling,
      mailbox: input.pins.mailbox,
      keys: input.keys,
      query: input.query,
      mode: { _tag: "reconnect", recipient: input.pins.keys },
      peer,
    });
  });
  let saved = input.pins.stun;
  // Only usable values are saved: a STUN URL this client can't parse means none.
  const save = (stun: string | undefined) => {
    if (stun === saved || input.saveStun === undefined) return Effect.void;
    saved = stun;
    return input.saveStun(stun);
  };
  return yield* Effect.gen(function* () {
    const offered = usable(input.pins.stun);
    let answer = yield* attempt(offered);
    const answered = usable(answer.stun);
    yield* save(answered);
    if (answered !== offered) {
      answer = yield* attempt(answered);
      yield* save(usable(answer.stun));
    }
    const stun = usable(answer.stun);
    yield* connect(peer!, answer.sdp).pipe(
      Effect.mapError((error) =>
        error.reason === "peer_failed" && stun === undefined
          ? new RtcDialError({ reason: "peer_failed", withoutStun: true })
          : error,
      ),
    );
    dtlsStalls.delete(input.environmentId);
    return peer!;
  }).pipe(
    Effect.mapError((error) => (dtls13 ? error : countDtlsStalls(input.environmentId, error))),
    Effect.onError(() => Effect.sync(() => peer?.close())),
  );
});

export const awaitForeground = (gate: RtcDialGate["Service"], foreground: boolean) =>
  Effect.callback<void>((resume) => {
    if (gate.isForeground() === foreground) return resume(Effect.void);
    let unsubscribe: (() => void) | undefined;
    let done = false;
    unsubscribe = gate.onChange((now) => {
      if (now !== foreground || done) return;
      done = true;
      unsubscribe?.();
      resume(Effect.void);
    });
    // A platform may report the change while subscribing.
    if (done) unsubscribe();
    return Effect.sync(() => unsubscribe?.());
  });

/**
 * `dial`, but only in the foreground where a platform gates it: a dial the app leaves for the
 * background is cancelled (its peer closed) and starts afresh once back, without failing, so no
 * retry ladder runs while suspended. The open timeout counts per foreground dial, so a hold
 * never times out the socket.
 */
export const dialInForeground = Effect.fn("RtcDialer.dialInForeground")(function* (
  input: RtcDialInput,
) {
  const gate = yield* Effect.serviceOption(RtcDialGate);
  if (Option.isNone(gate)) return yield* dial(input);
  for (;;) {
    if (!gate.value.isForeground()) {
      yield* Effect.logInfo("RTC dial waits for the app to return to the foreground.");
      yield* awaitForeground(gate.value, true);
    }
    const opened = yield* Effect.raceFirst(
      dial(input).pipe(Effect.asSome, Effect.timeout(RTC_SOCKET_OPEN_TIMEOUT)),
      awaitForeground(gate.value, false).pipe(Effect.as(Option.none<RtcPeer>())),
    );
    if (Option.isSome(opened)) return opened.value;
    yield* Effect.logInfo("RTC dial cancelled: the app went to the background.");
  }
});

/**
 * A `WebSocket` for the RPC session that dials on construction: CONNECTING until the verified
 * channel is attached, or closed with the `RtcDialError` as its `failure`.
 */
export const makeRtcWebSocket = (
  context: Context.Context<RtcPeerFactory | HttpClient.HttpClient>,
  input: RtcDialInput,
  /** Follows the peer's "http" channel while the socket lives; `onLost` ends the session. */
  attachHttp?: (peer: RtcPeer, onLost: () => void) => () => void,
): Socket.WebSocketLike => {
  let peer: RtcPeer | undefined;
  let detachHttp: (() => void) | undefined;
  let fiber: Fiber.Fiber<void> | undefined;
  const socket = new DataChannelWebSocket(undefined, {
    onClose: () => {
      detachHttp?.();
      peer?.close();
      if (fiber !== undefined) Effect.runFork(Fiber.interrupt(fiber));
    },
  });
  fiber = Effect.runForkWith(context)(
    dialInForeground(input).pipe(
      Effect.matchCause({
        onSuccess: (opened) => {
          peer = opened;
          if (socket.readyState === 3) return opened.close();
          socket.attach(holdMessages(opened.channel));
          // Closing "rpc" ends the socket, so the session reconnects like after any drop.
          detachHttp = attachHttp?.(opened, () => opened.channel.close());
        },
        onFailure: (cause) => {
          const error = cause.reasons.find((reason) => reason._tag === "Fail")?.error;
          if (error?._tag === "RtcDialError") input.onDialError?.(error);
          socket.fail(error ?? peerFailed(), "RTC dial failed");
        },
      }),
    ),
  );
  return socket as unknown as Socket.WebSocketLike;
};

/** Fresh keys for one pairing, with non-extractable private keys. */
export const generateKeys = generateRtcKeys().pipe(
  Effect.tapError((error) => Effect.logWarning("Could not generate RTC keys.", { error })),
  Effect.mapError(() => new RtcDialError({ reason: "unsupported" })),
);

export interface RtcPairing {
  readonly environmentId: EnvironmentId;
  /** Public pins to save in the connection catalog. */
  readonly pins: RtcEnvironmentPins;
  /** Store with `RtcClientKeyStore` under the route's connection id. */
  readonly keys: RtcKeys;
  /** The environment's name from its signed answer, for the entry until it first connects. */
  readonly name?: string;
}

/**
 * Pairs with the environment the link names, sealing only to the keys the link pins: a pair-offer
 * in PSK mode, then a verified pair-answer, which ends pairing. The peer closes unconnected and the
 * supervisor dials afresh with the answer's STUN server, which the pair-offer could not use: a
 * network path that fails later is a connection failure, not a pairing failure.
 */
export const pair = Effect.fn("RtcDialer.pair")(function* (input: {
  /** A parsed link, or the desktop window's bootstrap link, which has no ntfy server. */
  readonly link: {
    readonly fragment: Omit<RtcPairingLinkFragment, "nt"> & { readonly nt?: RtcNtfyUrl };
    readonly keys: Extract<RtcPairingLinkParse, { readonly _tag: "Valid" }>["keys"];
  };
  /** From `generateKeys`; the pair-answer binds the new session to their `kid`. */
  readonly keys: RtcKeys;
  readonly query: string;
  /** This device's name in the environment's Sharing & access list. */
  readonly label?: string | undefined;
  /** This device's keys from the pairing this one replaces, whose session then ends. */
  readonly replaces?: RtcKeys | undefined;
  /** Defaults to the link's ntfy server. */
  readonly signaling?: RtcSignalingTransport | undefined;
  /** The link is a guest link, so the offer comes from a guest's peer. */
  readonly guest?: true | undefined;
}) {
  const { link, keys } = input;
  const { fragment } = link;
  const signaling = input.signaling ?? (yield* defaultSignaling(fragment.nt));
  // Pairing works without the proof; the old session then ends when it expires.
  const prev =
    input.replaces === undefined
      ? undefined
      : yield* replacementProof({
          old: input.replaces,
          environmentId: fragment.env,
          environmentKid: yield* keyId(link.keys.sig),
          newKid: keys.kid,
        }).pipe(
          Effect.tapError(() => Effect.logWarning("Could not sign for the replaced RTC pairing.")),
          Effect.orElseSucceed(() => undefined),
        );
  const answer = yield* withPeer({ guest: input.guest }, (peer) =>
    negotiate({
      environmentId: fragment.env,
      signaling,
      mailbox: fragment.mb,
      keys,
      query: input.query,
      mode: {
        _tag: "pair",
        pairingCode: fragment.token,
        recipient: link.keys,
        label:
          clampLength(
            withoutHiddenCharacters(input.label ?? "").trim(),
            RTC_DEVICE_LABEL_MAX_LENGTH,
          ).trim() || undefined,
        prev,
      },
      peer,
    }).pipe(Effect.ensuring(Effect.sync(peer.close))),
  );
  if (answer.typ !== "pair-answer") return yield* new RtcDialError({ reason: "peer_failed" });
  const stun = signaling.local ? undefined : usableStun(answer.stun);
  return {
    environmentId: fragment.env,
    pins: {
      ...(fragment.nt === undefined ? {} : { nt: fragment.nt }),
      mailbox: answer.mb,
      keys: { sig: link.keys.sig, kem: link.keys.kem },
      clientKid: keys.kid,
      ...(stun === undefined ? {} : { stun }),
      ...(answer.turn === undefined ? {} : { turn: answer.turn }),
    },
    keys,
    ...(answer.name === undefined ? {} : { name: answer.name }),
  } satisfies RtcPairing;
});

const decodeBootstrapFragment = Schema.decodeUnknownOption(
  Schema.Struct({
    ...RtcPairingLinkFragmentSchema.fields,
    nt: Schema.optionalKey(RtcNtfyUrlSchema),
  }),
);

/**
 * The desktop window's one bootstrap pairing (design §7.4), over its local transport: the link's
 * fields come from the gateway through the desktop app, never from a URL anyone could send.
 */
export const pairLocal = Effect.fn("RtcDialer.pairLocal")(function* (input: {
  readonly link: {
    readonly env: string;
    readonly sig: string;
    readonly kem: string;
    readonly code: string;
    readonly mb: string;
  };
  readonly signaling: RtcSignalingTransport;
  /** The `/ws` query, as for `pair`: the environment refuses an incompatible orchestration protocol. */
  readonly query: string;
  readonly label?: string | undefined;
}) {
  const { link } = input;
  const fragment = Option.flatMap(canonicalPairingCode(link.code), (token) =>
    decodeBootstrapFragment({ token, env: link.env, sig: link.sig, kem: link.kem, mb: link.mb }),
  );
  const pinned = Option.flatMap(fragment, pinnedKeysFromLink);
  if (Option.isNone(fragment) || Option.isNone(pinned)) {
    return yield* new RtcDialError({ reason: "unsupported" });
  }
  const keys = yield* generateKeys;
  return yield* pair({
    link: { fragment: fragment.value, keys: pinned.value },
    keys,
    query: input.query,
    label: input.label,
    signaling: input.signaling,
  });
});
