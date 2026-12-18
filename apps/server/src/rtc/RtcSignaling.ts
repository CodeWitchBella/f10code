// The environment's side of end-to-end encrypted signaling: one ntfy subscription over every
// pairing and device mailbox; verified offers get a WebRTC peer that runs the unchanged /ws route.
// ntfy is untrusted: logs carry reason categories only, never topics, codes, tokens or SDP.
import {
  AuthStandardClientScopes,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  type EnvironmentId,
  hasRtcSignalingSettings,
  isAllowedRtcServiceUrl,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  RTC_ENVIRONMENT_NAME_MAX_LENGTH,
  RtcSignalingError,
  RtcTopicPrefix,
  type RtcCreatePairingLinkInput,
  type RtcCreatePairingLinkResult,
  type RtcKnownRefusalReason,
  type RtcMailboxTopic,
  type RtcOffer,
  type RtcPairOffer,
  type RtcPublicKeys,
  type RtcServerInfo,
  RtcSignalingStatus,
  type RtcTestSignalingResult,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import {
  type NtfyMailboxConfig,
  type NtfySubscriptionEvent,
  publish,
  subscribeWithRetry,
} from "@t3tools/shared/rtc/ntfyMailbox";
import { formatRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import { clampLength } from "@t3tools/shared/String";
import {
  compressPublicKey,
  makeReplayWindow,
  openVerified,
  randomId,
  RtcMessageError,
  sealMessage,
  type RtcKeys,
  type VerifiedRtcPublicKeys,
} from "@t3tools/shared/rtc/protocol";
import { fitSdp } from "@t3tools/shared/rtc/sdp";
import {
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
} from "@t3tools/shared/socketFrameParts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Filter from "effect/Filter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { FetchHttpClient, HttpClient, HttpServerRequest } from "effect/http";
import * as Socket from "effect/socket/Socket";

import packageJson from "../../package.json" with { type: "json" };
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AuthRtcPairingLinkRecord } from "../persistence/AuthPairingLinks.ts";
import type {
  AuthSessionRevokedRtcDeviceRecord,
  AuthSessionRtcDeviceRecord,
} from "../persistence/AuthSessions.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { WsRpcRoute } from "../wsRpcRoute.ts";
import { RtcEnvironmentKeys } from "./RtcEnvironmentKeys.ts";
import { RtcHttpChannel } from "./RtcHttpChannel.ts";
import { type RtcPeer, RtcPeers } from "./RtcPeers.ts";
import { runSignalingChecks } from "./signalingChecks.ts";

/** Peers answered but not yet connected, across all clients. */
const MAX_PENDING_PEERS = 16;
/** Pending and live peers of one session: each tab keeps its own (`rpc` and `http` channels). */
const MAX_PEERS_PER_SESSION = 8;
/** Frames being opened and answered at once; more are dropped (ntfy rate limits senders too). */
const MAX_FRAMES_IN_FLIGHT = 32;
/** Picks up pairing links another process (`t3 pair --rtc`) wrote to the database. */
const RECONCILE_INTERVAL = Duration.seconds(10);
const REFRESH_DEBOUNCE = Duration.millis(100);
const equivalentStatus = Schema.toEquivalence(RtcSignalingStatus);
/** How long a new subscription may take to open before the one it replaces is closed anyway. */
const SWAP_OPEN_TIMEOUT = Duration.seconds(15);
/** A new mailbox is announced (link, pair answer) only once it is being read. */
const MAILBOX_OPEN_TIMEOUT = Duration.seconds(15);
const KEYS_RETRY_DELAY = Duration.seconds(30);
/** Then signaling waits for the next settings change. */
const KEYS_RETRY_TIMES = 20;
const SEEN_FRAME_IDS = 512;
/**
 * A revoked device's verified offer gets a "revoked" refusal so it stops dialing. Each costs an
 * ntfy publish from the environment's budget, so they are capped per device and overall.
 */
const REVOKED_REPLIES_PER_DEVICE = { limit: 3, period: Duration.hours(24) };
const REVOKED_REPLIES_OVERALL = { limit: 30, period: Duration.hours(1) };

/** The `/ws` query parameters the route reads. Anything else a client sends is dropped. */
const WS_QUERY_PARAMS = [
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  CLIENT_CAPABILITIES_QUERY_PARAM,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  SOCKET_FRAME_PARTS_QUERY_PARAM,
  "clientSurface",
  "clientAppVersion",
  "clientDeviceType",
  "clientOs",
  "clientOsMajorVersion",
  "clientWebDeployment",
  "clientBrowser",
  "clientDeviceModel",
  "clientDevice",
  "connectionMethod",
] as const;

type Mailbox =
  | { readonly kind: "pairing"; readonly link: AuthRtcPairingLinkRecord }
  | { readonly kind: "device"; readonly device: AuthSessionRtcDeviceRecord }
  | { readonly kind: "revoked"; readonly device: AuthSessionRevokedRtcDeviceRecord };

interface SignalingConfig {
  readonly ntfy: NtfyMailboxConfig;
  readonly ntfyUrl: string;
  readonly topicPrefix: RtcTopicPrefix;
  /** Compares configurations without exposing the token. */
  readonly identity: string;
}

type Desired =
  | { readonly _tag: "Off" }
  | { readonly _tag: "Unconfigured" }
  | { readonly _tag: "On"; readonly config: SignalingConfig };

interface Active {
  readonly config: SignalingConfig;
  readonly keys: RtcKeys;
  readonly environmentId: EnvironmentId;
  readonly srv: RtcServerInfo;
}

const OFF_STATUS: RtcSignalingStatus = {
  enabled: false,
  configured: false,
  subscription: "off",
  mailboxes: 0,
  liveChannels: 0,
};

const isTopicPrefix = Schema.is(RtcTopicPrefix);

/** Sliding-window counters in memory: a restart forgets them, which only re-allows a few replies. */
export const makeReplyBudget = () => {
  const perDevice = new Map<string, Array<number>>();
  let overall: Array<number> = [];
  const within = (times: ReadonlyArray<number>, now: number, period: Duration.Duration) =>
    times.filter((time) => now - time < Duration.toMillis(period));
  const available = (device: string, now: number) => {
    overall = within(overall, now, REVOKED_REPLIES_OVERALL.period);
    for (const [key, times] of perDevice) {
      const kept = within(times, now, REVOKED_REPLIES_PER_DEVICE.period);
      if (kept.length === 0) perDevice.delete(key);
      else perDevice.set(key, kept);
    }
    return (
      (perDevice.get(device)?.length ?? 0) < REVOKED_REPLIES_PER_DEVICE.limit &&
      overall.length < REVOKED_REPLIES_OVERALL.limit
    );
  };
  return {
    /** Whether `device` could get a reply now, without spending one. */
    available,
    /** Spends one reply for `device`, or returns false when its or the overall cap is reached. */
    take: (device: string, now: number) => {
      if (!available(device, now)) return false;
      perDevice.set(device, [...(perDevice.get(device) ?? []), now]);
      overall.push(now);
      return true;
    },
  };
};

export const mailboxTopic = (prefix: string, mailboxId: string): RtcMailboxTopic =>
  `f10-in-${prefix}-${mailboxId}`;

/** The link pins the environment's keys: it carries them compressed, with the environment id. */
export const rtcPairingUrl = (input: {
  readonly webAppUrl: string;
  readonly token: string;
  readonly environmentId: EnvironmentId;
  readonly keys: RtcPublicKeys;
  readonly ntfyUrl: string;
  readonly mailbox: RtcMailboxTopic;
}): Option.Option<string> =>
  Option.flatMap(
    Option.all({ sig: compressPublicKey(input.keys.sig), kem: compressPublicKey(input.keys.kem) }),
    ({ sig, kem }) =>
      formatRtcPairingLink(input.webAppUrl, {
        token: input.token,
        env: input.environmentId,
        sig,
        kem,
        nt: input.ntfyUrl,
        mb: input.mailbox,
      }),
  );

const isCompatibleQuery = (query: string) =>
  new URLSearchParams(query).get(ORCHESTRATION_PROTOCOL_QUERY_PARAM) ===
  String(ORCHESTRATION_PROTOCOL_VERSION);

const rtcWsRequests = new WeakSet<HttpServerRequest.HttpServerRequest>();

/** Whether `/ws` is serving an RTC "rpc" channel. Unforgeable: no header or host says so. */
export const isRtcWsRequest = (request: HttpServerRequest.HttpServerRequest) =>
  rtcWsRequests.has(request);

/** What `/ws` would have received, with only the parameters it reads and the channel as socket. */
export const rtcWsRequest = (query: string, socket: DataChannelWebSocket) => {
  const offered = new URLSearchParams(query);
  const kept = new URLSearchParams();
  for (const name of WS_QUERY_PARAMS) {
    const value = offered.get(name);
    if (value !== null) kept.set(name, value);
  }
  const request = HttpServerRequest.fromWeb(new Request(`http://rtc.invalid/ws?${kept}`));
  const upgrade = Socket.fromWebSocket(
    Effect.acquireRelease(Effect.succeed(socket as unknown as globalThis.WebSocket), (ws) =>
      Effect.sync(() => ws.close()),
    ),
    { disableReconnects: true },
  );
  const rtcRequest = Object.create(request, { upgrade: { value: upgrade } }) as typeof request;
  rtcWsRequests.add(rtcRequest);
  return rtcRequest;
};

export class RtcSignaling extends Context.Service<
  RtcSignaling,
  {
    readonly status: Stream.Stream<RtcSignalingStatus>;
    /** A plain pairing link whose mailbox is already being read, as an RTC pairing URL. */
    readonly createPairingLink: (
      input: RtcCreatePairingLinkInput,
    ) => Effect.Effect<RtcCreatePairingLinkResult, RtcSignalingError>;
    /** Checks the saved ntfy server's ACLs and limits with the saved token. */
    readonly testSignaling: () => Effect.Effect<RtcTestSignalingResult, RtcSignalingError>;
    /**
     * Follows the settings and serves accepted channels through `route` until the scope closes,
     * and "http" channels through the caller's `RtcHttpChannel`. The `/ws` layer starts it, since
     * that is where the routes exist.
     */
    readonly run: (route: WsRpcRoute["Service"]) => Effect.Effect<never, never, Scope.Scope>;
  }
>()("t3/rtc/RtcSignaling") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const secretResolver = yield* SecretResolver.SecretResolver;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const pairingGrants = yield* PairingGrantStore.PairingGrantStore;
  const environmentIdentity = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const environmentKeys = yield* RtcEnvironmentKeys;
  const peers = yield* RtcPeers;
  const httpClient = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  const status = yield* SubscriptionRef.make(OFF_STATUS);
  const openTopics = yield* SubscriptionRef.make<ReadonlySet<string>>(new Set());
  const refreshRequests = yield* Queue.sliding<void>(1);
  const replays = makeReplayWindow();
  const revokedReplies = makeReplyBudget();
  let active: Active | undefined;
  let mailboxes = new Map<string, Mailbox>();
  let pendingPeers = 0;
  let liveChannels = 0;
  let framesInFlight = 0;
  const peersPerSession = new Map<string, number>();
  const seenFrameIds = new Set<string>();

  // ntfy is untrusted: no trace headers, no redirects to somewhere else.
  const withHttp = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );

  const updateStatus = (patch: (current: RtcSignalingStatus) => RtcSignalingStatus) =>
    SubscriptionRef.update(status, patch);
  const withoutFailure = ({ lastFailure: _, ...rest }: RtcSignalingStatus): RtcSignalingStatus =>
    rest;
  const setCounts = updateStatus((current) => ({
    ...current,
    mailboxes: mailboxes.size,
    liveChannels,
  }));

  const drop = (reason: string) => Effect.logDebug("RTC signaling dropped a message", { reason });

  const desiredFrom = Effect.fn("RtcSignaling.desiredFrom")(function* (
    current: ServerSettingsValue,
  ): Effect.fn.Return<Desired> {
    if (!current.rtcRemoteAccessEnabled) return { _tag: "Off" };
    const { ntfyUrl, ntfyToken, topicPrefix } = current.rtcSignaling;
    // The prefix check repeats only to narrow its type.
    if (!hasRtcSignalingSettings(current) || !isTopicPrefix(topicPrefix)) {
      return { _tag: "Unconfigured" };
    }
    const token = yield* requireSettingsSecret(secretResolver, ntfyToken).pipe(
      Effect.tapError(() => Effect.logWarning("RTC signaling could not read the ntfy token")),
      Effect.option,
    );
    if (Option.isNone(token) || token.value.trim() === "") return { _tag: "Unconfigured" };
    return {
      _tag: "On",
      config: {
        ntfy: { baseUrl: ntfyUrl, token: Redacted.make(token.value) },
        ntfyUrl,
        topicPrefix,
        identity: `${ntfyUrl}\0${topicPrefix}\0${yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(token.value))}`,
      },
    };
  });

  const sameDesired = (a: Desired, b: Desired) =>
    a._tag === b._tag && (a._tag !== "On" || a.config.identity === (b as typeof a).config.identity);

  const loadMailboxes = Effect.fn("RtcSignaling.loadMailboxes")(function* (prefix: string) {
    const [links, devices, revoked] = yield* Effect.all([
      auth.listRtcPairingLinks(),
      auth.listRtcDevices(),
      auth.listRevokedRtcDevices(),
    ]);
    const next = new Map<string, Mailbox>();
    for (const device of revoked) {
      next.set(mailboxTopic(prefix, device.mailboxId), { kind: "revoked", device });
    }
    for (const link of links)
      next.set(mailboxTopic(prefix, link.mailboxId), { kind: "pairing", link });
    for (const device of devices) {
      next.set(mailboxTopic(prefix, device.mailboxId), { kind: "device", device });
    }
    return next;
  });

  const answerFields = Effect.fn("RtcSignaling.answerFields")(function* (
    context: Active,
    offer: RtcPairOffer | RtcOffer,
  ) {
    return {
      v: 1 as const,
      env: offer.env,
      kid: context.keys.kid,
      iat: yield* Clock.currentTimeMillis,
      nonce: randomId(),
      re: offer.nonce,
      srv: context.srv,
    };
  });

  /** Signed and sealed like an answer, before any peer exists; a pairing refusal spends no code. */
  const refuse = Effect.fn("RtcSignaling.refuse")(function* (
    context: Active,
    offer: RtcPairOffer | RtcOffer,
    reply:
      | {
          readonly typ: "pair-answer";
          readonly recipient: VerifiedRtcPublicKeys;
          readonly code: string;
        }
      | { readonly typ: "answer"; readonly recipient: RtcPublicKeys },
    error: RtcKnownRefusalReason,
  ) {
    const fields = { ...(yield* answerFields(context, offer)), sdp: "" as const, error };
    const frame =
      reply.typ === "pair-answer"
        ? yield* sealMessage({
            payload: { ...fields, typ: "pair-answer" },
            sender: context.keys,
            recipient: reply.recipient,
            pairingCode: reply.code,
          })
        : yield* sealMessage({
            payload: { ...fields, typ: "answer" },
            sender: context.keys,
            recipient: reply.recipient,
          });
    yield* withHttp(publish(context.config.ntfy, offer.reply, frame));
    yield* drop(`refused: ${error}`);
  });

  /** Re-reads the mailbox set and waits until `topic` is in the open subscription. */
  const awaitMailboxOpen = Effect.fn("RtcSignaling.awaitMailboxOpen")(function* (topic: string) {
    yield* Queue.offer(refreshRequests, undefined);
    return yield* SubscriptionRef.changes(openTopics).pipe(
      Stream.filter((topics) => topics.has(topic)),
      Stream.runHead,
      Effect.timeoutOption(MAILBOX_OPEN_TIMEOUT),
      Effect.map(Option.flatten),
    );
  });

  /** Takes a pending-peer slot and one of `key`'s peers, or nothing when either is full. */
  const reservePeer = (key: string) => {
    if (pendingPeers >= MAX_PENDING_PEERS) return false;
    const count = peersPerSession.get(key) ?? 0;
    if (count >= MAX_PEERS_PER_SESSION) return false;
    pendingPeers += 1;
    peersPerSession.set(key, count + 1);
    return true;
  };

  const releasePeer = (key: string) => {
    const count = (peersPerSession.get(key) ?? 1) - 1;
    if (count <= 0) peersPerSession.delete(key);
    else peersPerSession.set(key, count);
  };

  /**
   * Runs the checks between reserving and building a peer. The slot is reserved before the nonce
   * is recorded, so a resend of an offer dropped as busy is answered once there is room; it is
   * given back unless `checks` returns true (then `connectPeer` owns it).
   */
  const holdReservation = <E, R>(key: string, checks: Effect.Effect<boolean, E, R>) =>
    checks.pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) && exit.value
          ? Effect.void
          : Effect.sync(() => {
              pendingPeers -= 1;
              releasePeer(key);
            }),
      ),
    );

  /**
   * Answers, authorizes, publishes the sealed answer, waits for the "rpc" channel and runs `/ws` on
   * it, and hands the "http" channel to `RtcHttpChannel`. The caller has reserved a slot under
   * `reservation`; it is released on every path. Everything lives in one scope: when the route ends
   * (socket closed, session revoked) the peer and both channels close.
   */
  const connectPeer = Effect.fn("RtcSignaling.connectPeer")(function* <Admitted>(input: {
    readonly context: Active;
    readonly route: WsRpcRoute["Service"];
    readonly offer: RtcPairOffer | RtcOffer;
    readonly reservation: string;
    /** Runs before any peer exists, so an offer it refuses builds none. */
    readonly admit: Effect.Effect<
      Admitted,
      EnvironmentAuth.ServerAuthRtcSessionUnavailableError | EnvironmentAuth.ServerAuthInternalError
    >;
    /** Runs once the answer SDP exists, so nothing is granted for an offer the peer rejects. */
    readonly authorize: (
      answer: Pick<RtcPeer, "answerSdp" | "stun">,
      admitted: Admitted,
    ) => Effect.Effect<
      {
        readonly session: EnvironmentAuth.AuthenticatedSession;
        readonly frame: Uint8Array;
        /** Takes back what `authorize` granted when its answer is never sent. */
        readonly undo: Effect.Effect<void>;
      },
      | RtcMessageError
      | EnvironmentAuth.ServerAuthRtcPairingRefusedError
      | EnvironmentAuth.ServerAuthRtcSessionUnavailableError
      | EnvironmentAuth.ServerAuthInternalError
    >;
  }) {
    let reservation = input.reservation;
    let pending = true;
    let live = false;
    const settle = Effect.sync(() => {
      if (pending) pendingPeers -= 1;
      pending = false;
    });
    yield* Effect.gen(function* () {
      const admitted = yield* input.admit;
      const resolveMdns = yield* settings.getSettings.pipe(
        Effect.map((current) => current.rtcResolveMdns),
        Effect.orElseSucceed(() => true),
      );
      const peer = yield* peers.answer(input.offer.sdp, {
        mdns: resolveMdns ? "query-only" : "off",
      });
      const authorized = yield* input.authorize(peer, admitted);
      const { sessionId } = authorized.session;
      if (sessionId !== reservation) {
        // Resuming picks the kid's newest session, which may already hold its share of peers.
        const count = peersPerSession.get(sessionId) ?? 0;
        if (count >= MAX_PEERS_PER_SESSION) {
          yield* authorized.undo;
          return yield* drop("busy");
        }
        releasePeer(reservation);
        peersPerSession.set(sessionId, count + 1);
        reservation = sessionId;
      }
      // Attached before the answer goes out, so nothing the client sends on it is missed.
      const httpChannel = yield* RtcHttpChannel;
      yield* Effect.forkScoped(httpChannel.serve(peer.http, authorized.session), {
        startImmediately: true,
      });
      yield* withHttp(publish(input.context.config.ntfy, input.offer.reply, authorized.frame)).pipe(
        Effect.onError(() => authorized.undo),
      );
      const socket = yield* peer.channel;
      yield* settle;
      live = true;
      liveChannels += 1;
      yield* setCounts;
      yield* Effect.addFinalizer(() => Effect.sync(() => socket.close()));
      yield* input.route.serve(
        rtcWsRequest(input.offer.query, socket),
        Effect.succeed(authorized.session),
      );
    }).pipe(
      Effect.scoped,
      Effect.catchTags({
        RtcPeerError: (error) => drop(`peer ${error.stage} ${error.reason}`),
        RtcMessageError: (error) => drop(`answer ${error.reason}`),
        NtfyMailboxError: (error) => drop(`answer publish ${error.category}`),
        ServerAuthRtcPairingRefusedError: (error) => drop(`pairing ${error.reason}`),
        ServerAuthRtcSessionUnavailableError: (error) => drop(`session ${error.reason}`),
      }),
      Effect.catch((error) => Effect.logWarning("RTC signaling could not answer an offer", error)),
      Effect.ensuring(
        Effect.gen(function* () {
          yield* settle;
          releasePeer(reservation);
          if (live) {
            liveChannels -= 1;
            yield* setCounts;
          }
        }),
      ),
    );
  });

  const handlePairOffer = Effect.fn("RtcSignaling.handlePairOffer")(function* (
    context: Active,
    route: WsRpcRoute["Service"],
    channels: FiberSet.FiberSet<unknown, unknown>,
    link: AuthRtcPairingLinkRecord,
    frame: Uint8Array,
  ) {
    const code = link.credential;
    const offer = yield* openVerified({
      frame,
      environmentId: context.environmentId,
      typ: "pair-offer",
      recipient: context.keys.kem,
      pairingCode: code,
    });
    // Held from before the code is spent: a busy environment leaves the link usable.
    const reservation = `pairing:${randomId()}`;
    if (!reservePeer(reservation)) return yield* drop("busy");
    const admitted = yield* holdReservation(
      reservation,
      Effect.gen(function* () {
        yield* replays.accept(offer);
        if (isCompatibleQuery(offer.query)) return true;
        yield* refuse(
          context,
          offer,
          { typ: "pair-answer", recipient: offer.keys, code },
          "orchestration_protocol_incompatible",
        );
        return false;
      }),
    );
    if (!admitted) return;
    const authorize = ({ answerSdp: sdp, stun }: Pick<RtcPeer, "answerSdp" | "stun">) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const paired = yield* auth.pairRtcDevice({
            credential: code,
            keys: offer.keys,
            ...(offer.label === undefined ? {} : { label: offer.label }),
          });
          const undo = auth.revokeSession(paired.session.sessionId).pipe(Effect.ignore);
          const mb = mailboxTopic(context.config.topicPrefix, paired.mailboxId);
          const sealed = Effect.gen(function* () {
            // The client reconnects there right after pairing; ntfy keeps nothing for later subscribers.
            if (Option.isNone(yield* awaitMailboxOpen(mb))) {
              yield* drop("device mailbox not open yet");
            }
            const fields = yield* answerFields(context, offer);
            const name = clampLength(
              (yield* serverEnvironment.getDescriptor).label.trim(),
              RTC_ENVIRONMENT_NAME_MAX_LENGTH,
            ).trim();
            return yield* sealMessage({
              payload: fitSdp({
                ...fields,
                typ: "pair-answer",
                sdp,
                ...(stun === undefined ? {} : { stun }),
                keys: context.keys.publicKeys,
                mb,
                ...(name === "" ? {} : { name }),
              }),
              sender: context.keys,
              recipient: offer.keys,
              pairingCode: code,
            });
          });
          const answer = yield* restore(sealed).pipe(Effect.onError(() => undo));
          return { session: paired.session, frame: answer, undo };
        }),
      );
    yield* FiberSet.run(
      channels,
      connectPeer({ context, route, offer, reservation, admit: Effect.void, authorize }),
    );
  });

  const handleOffer = Effect.fn("RtcSignaling.handleOffer")(function* (
    context: Active,
    route: WsRpcRoute["Service"],
    channels: FiberSet.FiberSet<unknown, unknown>,
    device: AuthSessionRtcDeviceRecord,
    frame: Uint8Array,
  ) {
    const offer = yield* openVerified({
      frame,
      environmentId: context.environmentId,
      typ: "offer",
      recipient: context.keys.kem,
      signer: device.keys,
    });
    // The mailbox belongs to one device: another paired device's offer is not read here.
    if (offer.kid !== device.kid) return yield* drop("kid");
    if (!reservePeer(device.sessionId)) return yield* drop("busy");
    const admitted = yield* holdReservation(
      device.sessionId,
      Effect.gen(function* () {
        yield* replays.accept(offer);
        if (isCompatibleQuery(offer.query)) return true;
        yield* refuse(
          context,
          offer,
          { typ: "answer", recipient: device.keys },
          "orchestration_protocol_incompatible",
        );
        return false;
      }),
    );
    if (!admitted) return;
    // Resumed before the peer is built, so a revoked device's offer builds none.
    const admit = auth.resumeRtcSession({ kid: device.kid, keys: device.keys });
    const authorize = Effect.fn("RtcSignaling.answerDevice")(function* (
      { answerSdp: sdp, stun }: Pick<RtcPeer, "answerSdp" | "stun">,
      session: EnvironmentAuth.AuthenticatedSession,
    ) {
      const fields = yield* answerFields(context, offer);
      const answer = yield* sealMessage({
        payload: fitSdp({ ...fields, typ: "answer", sdp, ...(stun === undefined ? {} : { stun }) }),
        sender: context.keys,
        recipient: device.keys,
      });
      return { session, frame: answer, undo: Effect.void };
    });
    yield* FiberSet.run(
      channels,
      connectPeer({ context, route, offer, reservation: device.sessionId, admit, authorize }),
    );
  });

  /** Only an offer signed by the revoked device's own keys, fresh and not replayed, gets the reply. */
  const handleRevokedOffer = Effect.fn("RtcSignaling.handleRevokedOffer")(function* (
    context: Active,
    device: AuthSessionRevokedRtcDeviceRecord,
    frame: Uint8Array,
  ) {
    const offer = yield* openVerified({
      frame,
      environmentId: context.environmentId,
      typ: "offer",
      recipient: context.keys.kem,
      signer: device.keys,
    });
    if (offer.kid !== device.kid) return yield* drop("kid");
    // Checked before the nonce is recorded: a device past its cap adds nothing to the window.
    const now = yield* Clock.currentTimeMillis;
    if (!revokedReplies.available(device.kid, now)) return yield* drop("revoked reply cap");
    yield* replays.accept(offer);
    if (!revokedReplies.take(device.kid, now)) return yield* drop("revoked reply cap");
    yield* refuse(context, offer, { typ: "answer", recipient: device.keys }, "revoked");
  });

  const handleFrame = Effect.fn("RtcSignaling.handleFrame")(
    function* (
      context: Active,
      route: WsRpcRoute["Service"],
      channels: FiberSet.FiberSet<unknown, unknown>,
      mailbox: Mailbox,
      frame: Uint8Array,
    ) {
      // Only a frame that opens and verifies can lead to a publish: anything else on a mailbox,
      // including the pairing mailbox anyone with the link knows, costs the environment's ntfy
      // budget nothing.
      switch (mailbox.kind) {
        case "pairing":
          return yield* handlePairOffer(context, route, channels, mailbox.link, frame);
        case "device":
          return yield* handleOffer(context, route, channels, mailbox.device, frame);
        case "revoked":
          return yield* handleRevokedOffer(context, mailbox.device, frame);
      }
    },
    (effect) =>
      effect.pipe(
        Effect.catchTags({
          RtcMessageError: (error) => drop(error.reason),
          NtfyMailboxError: (error) => drop(`publish ${error.category}`),
        }),
        Effect.catchCause((cause) =>
          Effect.logWarning("RTC signaling could not handle a message", cause),
        ),
      ),
  );

  /** Reads the current mailbox set until the next set replaces it. */
  const serveMailboxes = Effect.fn("RtcSignaling.serveMailboxes")(function* (
    config: SignalingConfig,
    route: WsRpcRoute["Service"],
    channels: FiberSet.FiberSet<unknown, unknown>,
  ) {
    const handlers = yield* FiberSet.make<unknown, unknown>();
    yield* updateStatus((current) => ({
      ...withoutFailure(current),
      enabled: true,
      configured: true,
      subscription: "connecting",
    }));
    const keysFailed = (subscription: "retrying" | "stopped") =>
      updateStatus((current) => ({
        ...current,
        subscription,
        lastFailure: { category: "keys_unavailable" },
      }));
    const keys = yield* environmentKeys.get.pipe(
      Effect.tapError((error) =>
        Effect.andThen(
          keysFailed("retrying"),
          Effect.logError("RTC signaling could not load its keys", error),
        ),
      ),
      Effect.retry({ schedule: Schedule.spaced(KEYS_RETRY_DELAY), times: KEYS_RETRY_TIMES }),
      Effect.tapError(() => keysFailed("stopped")),
    );
    const environmentId = yield* environmentIdentity.getEnvironmentId;
    const context: Active = {
      config,
      keys,
      environmentId,
      srv: { op: ORCHESTRATION_PROTOCOL_VERSION, sv: packageJson.version },
    };
    active = context;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (active === context) active = undefined;
        mailboxes = new Map();
        yield* SubscriptionRef.set(openTopics, new Set());
        yield* setCounts;
      }),
    );

    const dispatch = Effect.fn("RtcSignaling.dispatch")(function* (
      event: Extract<NtfySubscriptionEvent, { _tag: "Frame" }>,
    ) {
      const { topic, id, frame } = event.frame;
      // Two subscriptions overlap while the mailbox set changes.
      if (seenFrameIds.has(id)) return;
      seenFrameIds.add(id);
      if (seenFrameIds.size > SEEN_FRAME_IDS) {
        seenFrameIds.delete(seenFrameIds.values().next().value!);
      }
      const mailbox = mailboxes.get(topic);
      if (mailbox === undefined) return yield* drop("mailbox no longer read");
      if (framesInFlight >= MAX_FRAMES_IN_FLIGHT) return yield* drop("busy");
      framesInFlight += 1;
      yield* FiberSet.run(
        handlers,
        handleFrame(context, route, channels, mailbox, frame).pipe(
          Effect.ensuring(Effect.sync(() => (framesInFlight -= 1))),
        ),
      );
    });

    let generation = 0;
    let current: Fiber.Fiber<unknown, unknown> | undefined;
    const resubscribe = Effect.fn("RtcSignaling.resubscribe")(function* (
      next: Map<string, Mailbox>,
    ) {
      mailboxes = next;
      yield* setCounts;
      const mine = ++generation;
      const previous = current;
      if (next.size === 0) {
        current = undefined;
        if (previous) yield* Fiber.interrupt(previous);
        yield* SubscriptionRef.set(openTopics, new Set());
        // Nothing to read yet; pairing a device creates the first mailbox.
        return yield* updateStatus((status) => ({
          ...withoutFailure(status),
          subscription: "live",
        }));
      }
      const topics = [...next.keys()];
      const opened = yield* Deferred.make<void>();
      const onEvent = Effect.fn("RtcSignaling.onSubscriptionEvent")(function* (
        event: NtfySubscriptionEvent,
      ) {
        if (event._tag === "Frame") return yield* dispatch(event);
        if (event._tag === "Open") yield* Deferred.succeed(opened, undefined);
        if (mine !== generation) return;
        if (event._tag === "Open") {
          yield* SubscriptionRef.set(openTopics, new Set(topics));
          yield* updateStatus((status) => ({ ...withoutFailure(status), subscription: "live" }));
        } else {
          yield* SubscriptionRef.set(openTopics, new Set());
          yield* updateStatus((status) => ({
            ...status,
            subscription: "retrying",
            lastFailure: {
              category: event.error.category,
              ...(event.error.httpStatus === undefined
                ? {}
                : { httpStatus: event.error.httpStatus }),
            },
          }));
        }
      });
      current = yield* subscribeWithRetry(config.ntfy, topics).pipe(
        Stream.runForEach(onEvent),
        withHttp,
        Effect.forkScoped,
      );
      // Overlap: the old subscription keeps reading until the new one is open.
      yield* Deferred.await(opened).pipe(Effect.timeout(SWAP_OPEN_TIMEOUT), Effect.ignore);
      if (previous) yield* Fiber.interrupt(previous);
    });

    const sameTopics = (a: Map<string, Mailbox>, b: Map<string, Mailbox>) =>
      a.size === b.size && [...a.keys()].every((topic) => b.has(topic));

    const refreshTriggers: ReadonlyArray<Stream.Stream<unknown>> = [
      Stream.make(undefined),
      Stream.tick(RECONCILE_INTERVAL),
      Stream.fromQueue(refreshRequests),
      pairingGrants.streamChanges,
      sessions.streamChanges.pipe(Stream.filter((change) => change.type === "clientRemoved")),
    ];
    yield* Stream.mergeAll(refreshTriggers, { concurrency: "unbounded" }).pipe(
      Stream.debounce(REFRESH_DEBOUNCE),
      Stream.mapEffect(() =>
        loadMailboxes(config.topicPrefix).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("RTC signaling could not list mailboxes", error),
          ),
          Effect.option,
        ),
      ),
      Stream.filterMap(
        Filter.fromPredicateOption((next: Option.Option<Map<string, Mailbox>>) => next),
      ),
      // A revoked device keeps its topic: the same topics can still mean different mailboxes.
      Stream.runForEach((next) =>
        generation > 0 && sameTopics(mailboxes, next)
          ? Effect.sync(() => {
              mailboxes = next;
            })
          : resubscribe(next),
      ),
    );
    return yield* Effect.never;
  });

  let topicPrefix: string | undefined;
  /**
   * An unused link names its pairing mailbox under the prefix it was issued with, so a new prefix
   * (allowed only with no live devices) revokes them. Plain links carry a mailbox too and go with them.
   */
  const revokeLinksOnPrefixChange = Effect.fn("RtcSignaling.revokeLinksOnPrefixChange")(
    function* (current: ServerSettingsValue) {
      const previous = topicPrefix;
      topicPrefix = current.rtcSignaling.topicPrefix;
      if (previous === undefined || previous === topicPrefix) return;
      const links = yield* auth.listRtcPairingLinks();
      yield* Effect.forEach(links, (link) => auth.revokePairingLink(link.id), { discard: true });
    },
    Effect.catch((error) =>
      Effect.logWarning("RTC signaling could not revoke links after a topic prefix change", error),
    ),
  );

  const run: RtcSignaling["Service"]["run"] = Effect.fn("RtcSignaling.run")(
    function* (route) {
      const channels = yield* FiberSet.make<unknown, unknown>();
      const settingsChanges = Stream.unwrap(
        Effect.gen(function* () {
          const changes = yield* settings.subscribeChanges;
          const current = yield* settings.getSettings.pipe(Effect.option);
          return Option.isSome(current)
            ? Stream.concat(Stream.make(current.value), changes)
            : changes;
        }),
      );
      yield* settingsChanges.pipe(
        Stream.tap(revokeLinksOnPrefixChange),
        Stream.mapEffect(desiredFrom),
        Stream.changesWith(sameDesired),
        Stream.switchMap((desired) =>
          Stream.fromEffect(
            Effect.gen(function* () {
              if (desired._tag === "On") {
                return yield* Effect.scoped(serveMailboxes(desired.config, route, channels)).pipe(
                  Effect.catchCause((cause) => Effect.logError("RTC signaling stopped", cause)),
                );
              }
              // Turning RTC off, or clearing what it needs, is a way out that takes effect:
              // every live channel closes.
              yield* FiberSet.clear(channels);
              yield* updateStatus(() => ({
                ...OFF_STATUS,
                enabled: desired._tag === "Unconfigured",
                liveChannels,
              }));
            }),
          ),
        ),
        Stream.runDrain,
      );
      return yield* Effect.never;
    },
    Effect.catchCause((cause) => Effect.logError("RTC signaling stopped", cause)),
    Effect.andThen(Effect.never),
  );

  const fail = (reason: RtcSignalingError["reason"]) => new RtcSignalingError({ reason });

  const createPairingLink: RtcSignaling["Service"]["createPairingLink"] = Effect.fn(
    "RtcSignaling.createPairingLink",
  )(function* (input) {
    const current = yield* settings.getSettings.pipe(Effect.mapError(() => fail("unavailable")));
    if (!current.rtcRemoteAccessEnabled) return yield* fail("not_enabled");
    const context = active;
    if (context === undefined) {
      return yield* (yield* desiredFrom(current))._tag === "On"
        ? fail("unavailable")
        : fail("not_configured");
    }
    // Signaling hasn't caught up with a prefix change yet; a link now would name the old topic.
    if (context.config.topicPrefix !== current.rtcSignaling.topicPrefix) {
      return yield* fail("unavailable");
    }
    // No offer can be answered. Clients older than `transportStarting` can't show why while it starts.
    if (Option.getOrElse(yield* Stream.runHead(peers.transport), () => "ok") !== "ok") {
      return yield* fail("unavailable");
    }
    const webAppUrl = current.rtcSignaling.webAppUrl;
    if (webAppUrl === "") return yield* fail("web_app_url_missing");
    if (!isAllowedRtcServiceUrl(webAppUrl)) return yield* fail("web_app_url_invalid");

    const issued = yield* auth
      .createPairingLink({
        subject: "one-time-token",
        scopes: input.scopes ?? AuthStandardClientScopes,
        ...(input.label === undefined ? {} : { label: input.label }),
      })
      .pipe(Effect.mapError(() => fail("pairing_link_failed")));
    const revoke = auth.revokePairingLink(issued.id).pipe(Effect.ignore);
    const link = (yield* auth
      .listRtcPairingLinks()
      .pipe(Effect.mapError(() => fail("pairing_link_failed")))).find(
      (candidate) => candidate.id === issued.id,
    );
    if (link === undefined) return yield* Effect.andThen(revoke, fail("pairing_link_failed"));
    const topic = mailboxTopic(context.config.topicPrefix, link.mailboxId);
    const url = rtcPairingUrl({
      webAppUrl,
      token: issued.credential,
      environmentId: context.environmentId,
      keys: context.keys.publicKeys,
      ntfyUrl: context.config.ntfyUrl,
      mailbox: topic,
    });
    if (Option.isNone(url)) return yield* Effect.andThen(revoke, fail("pairing_link_failed"));

    if (Option.isNone(yield* awaitMailboxOpen(topic))) {
      const failure = (yield* SubscriptionRef.get(status)).lastFailure;
      yield* revoke;
      return yield* new RtcSignalingError({
        reason: "unavailable",
        ...(failure === undefined ? {} : failure),
      });
    }
    return { pairingLinkId: issued.id, url: url.value, expiresAt: issued.expiresAt };
  });

  const testSignaling: RtcSignaling["Service"]["testSignaling"] = Effect.fn(
    "RtcSignaling.testSignaling",
  )(function* () {
    const current = yield* settings.getSettings.pipe(Effect.mapError(() => fail("unavailable")));
    const desired = yield* desiredFrom({ ...current, rtcRemoteAccessEnabled: true });
    if (desired._tag !== "On") return yield* fail("not_configured");
    const liveSubscription =
      active?.config.identity === desired.config.identity &&
      (yield* SubscriptionRef.get(openTopics)).size > 0;
    const checks = yield* withHttp(runSignalingChecks({ ...desired.config, liveSubscription }));
    return { checks };
  });

  return RtcSignaling.of({
    // The peer process's health comes from RtcPeers, so ntfy events never touch it.
    status: Stream.zipLatestWith(
      SubscriptionRef.changes(status),
      peers.transport,
      (current, transport): RtcSignalingStatus => ({
        ...current,
        transportUnavailable: transport === "unavailable",
        ...(transport === "unavailable" && peers.unsupported ? { transportUnsupported: true } : {}),
        ...(transport === "starting" ? { transportStarting: true } : {}),
      }),
    ).pipe(Stream.changesWith(equivalentStatus)),
    createPairingLink,
    testSignaling,
    run,
  });
});

export const layer = Layer.effect(RtcSignaling, make);
