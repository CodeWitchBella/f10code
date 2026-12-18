import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
  type RtcPairingLinkFragment,
  type EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { type DataChannelLike, DataChannelWebSocket } from "@t3tools/shared/rtc/dataChannelSocket";
import { publish, subscribe } from "@t3tools/shared/rtc/ntfyMailbox";
import { parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import {
  generateRtcKeys,
  newReplyTopic,
  openVerified,
  randomId,
  RtcMessageError,
  sealMessage,
  type RtcKeys,
  type VerifiedRtcPublicKeys,
} from "@t3tools/shared/rtc/protocol";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientResponse, HttpServerResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "../auth/PairingGrantStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SecretResolver from "../secrets/SecretResolver.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import type { WsRpcRoute } from "../wsRpcRoute.ts";
import { layer as layerEnvironmentKeys } from "./RtcEnvironmentKeys.ts";
import { RtcHttpChannel } from "./RtcHttpChannel.ts";
import {
  RtcPeerError,
  RtcPeers,
  type RtcAnswerOptions,
  type RtcTransportState,
} from "./RtcPeers.ts";
import * as RtcSignaling from "./RtcSignaling.ts";

const NTFY_URL = "https://ntfy.test";
const COMPATIBLE_QUERY = `${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`;
const ANONYMOUS = { baseUrl: NTFY_URL };
const REJECTED_SDP = "v=0\r\nrejected";
const UNANSWERED_SDP = "v=0\r\nunanswered";

const RTC_SETTINGS = {
  rtcRemoteAccessEnabled: true,
  rtcSignaling: {
    ntfyUrl: NTFY_URL,
    ntfyToken: "tk_environment",
    topicPrefix: "prefix",
    webAppUrl: "https://app.test",
  },
} satisfies ServerSettingsPatch;

/** ntfy as the spec configures it: no cache, so only live subscribers get a message. */
const makeFakeNtfy = () => {
  const subscribers = new Set<{ topics: Set<string>; push: (line: string) => void }>();
  let nextId = 0;
  let requests = 0;
  const published: Array<string> = [];
  let rateLimited = false;
  const failingTopics = new Set<string>();
  let heldOpen: { requested: () => void; released: Promise<void> } | undefined;
  const encoder = new TextEncoder();
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests += 1;
      if (rateLimited)
        return HttpClientResponse.fromWeb(request, new Response("", { status: 429 }));
      const url = new URL(request.url);
      if (request.method === "POST") {
        const topic = url.pathname.slice(1);
        published.push(topic);
        if (failingTopics.has(topic)) {
          return HttpClientResponse.fromWeb(request, new Response("", { status: 500 }));
        }
        const message =
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
        const line = `${JSON.stringify({ id: `m${++nextId}`, event: "message", topic, message })}\n`;
        for (const subscriber of subscribers) {
          if (subscriber.topics.has(topic)) subscriber.push(line);
        }
        return HttpClientResponse.fromWeb(request, new Response("{}"));
      }
      const topics = new Set(
        url.pathname
          .slice(1)
          .replace(/\/json$/, "")
          .split(","),
      );
      let subscriber: { topics: Set<string>; push: (line: string) => void } | undefined;
      const hold = heldOpen;
      heldOpen = undefined;
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          subscriber = { topics, push: (line) => controller.enqueue(encoder.encode(line)) };
          subscribers.add(subscriber);
          if (hold) {
            hold.requested();
            await hold.released;
          }
          controller.enqueue(
            encoder.encode(`${JSON.stringify({ id: `o${++nextId}`, event: "open" })}\n`),
          );
        },
        cancel() {
          if (subscriber) subscribers.delete(subscriber);
        },
      });
      return HttpClientResponse.fromWeb(request, new Response(body));
    }),
  );
  return {
    client,
    subscriptions: () => subscribers.size,
    requests: () => requests,
    /** Topics published to, in order, by anyone (the test included). */
    published: () => [...published],
    rateLimit: () => {
      rateLimited = true;
    },
    failPublishesTo: (topic: string) => failingTopics.add(topic),
    /** The next subscription opens only once `release` is called. */
    holdNextOpen: () => {
      const { promise: requested, resolve: onRequested } = Promise.withResolvers<void>();
      const { promise: released, resolve: release } = Promise.withResolvers<void>();
      heldOpen = { requested: onRequested, released };
      return { requested: Effect.promise(() => requested), release: Effect.sync(release) };
    },
  };
};

class FakeChannel implements DataChannelLike {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();
  send() {}
  close() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    for (const listener of this.listeners.get("close") ?? []) listener({});
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
}

const makeHarness = Effect.gen(function* () {
  const ntfy = makeFakeNtfy();
  const drops = yield* Queue.unbounded<string>();
  const peersClosed = yield* Queue.unbounded<FakeChannel>();
  const served = yield* Queue.unbounded<EnvironmentAuth.AuthenticatedSession>();
  const routeEnds = yield* Deferred.make<void>();
  const unansweredGiveUp = yield* Deferred.make<void>();
  let peersBuilt = 0;
  const mdnsModes: Array<RtcAnswerOptions["mdns"]> = [];
  const transport = yield* SubscriptionRef.make<RtcTransportState>("ok");

  const peers = Layer.succeed(RtcPeers, {
    transport: SubscriptionRef.changes(transport),
    unsupported: false,
    answer: (sdp: string, options?: RtcAnswerOptions) =>
      Effect.gen(function* () {
        peersBuilt += 1;
        mdnsModes.push(options?.mdns);
        if (sdp === REJECTED_SDP) {
          return yield* new RtcPeerError({ stage: "answer", reason: "failed" });
        }
        // A client that never connects keeps its peer pending until the test gives up on it.
        if (sdp === UNANSWERED_SDP) {
          return {
            answerSdp: "v=0\r\nanswer",
            stun: undefined,
            channel: Deferred.await(unansweredGiveUp).pipe(
              Effect.andThen(new RtcPeerError({ stage: "connect", reason: "timeout" })),
            ),
            http: new FakeChannel(),
          };
        }
        const channel = new FakeChannel();
        yield* Effect.addFinalizer(() => Queue.offer(peersClosed, channel));
        return {
          answerSdp: "v=0\r\nanswer",
          stun: "stun:stun.example:3478",
          channel: Effect.succeed(new DataChannelWebSocket(channel)),
          http: new FakeChannel(),
        };
      }),
  });
  /** Session ids whose "http" channel was handed over, and whose handling ended. */
  const httpServed = yield* Queue.unbounded<string>();
  const httpEnded = yield* Queue.unbounded<string>();
  const httpChannel = Layer.succeed(RtcHttpChannel, {
    serve: (_channel, session) =>
      Queue.offer(httpServed, session.sessionId).pipe(
        Effect.andThen(Effect.never),
        Effect.onInterrupt(() => Queue.offer(httpEnded, session.sessionId)),
      ),
  });
  const route: WsRpcRoute["Service"] = {
    serve: (_request, authenticate) =>
      Effect.gen(function* () {
        yield* Queue.offer(served, yield* Effect.orDie(authenticate));
        // Revocation ends the real route through awaitInvalidation; ws.test.ts covers that part.
        yield* Deferred.await(routeEnds);
        return HttpServerResponse.empty();
      }),
  };
  const environment = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.die("unused"),
    // Signaling reads only the name.
    getDescriptor: Effect.succeed({ label: " Build box " } as ExecutionEnvironmentDescriptor),
  });
  const layerAuth = EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
  );
  const layer = RtcSignaling.layer.pipe(
    Layer.provideMerge(layerEnvironmentKeys),
    Layer.provideMerge(layerAuth),
    Layer.provide(peers),
    Layer.provideMerge(httpChannel),
    Layer.provide(environment),
    Layer.provideMerge(SecretResolver.layer),
    Layer.provideMerge(ServerSettingsService.layer.pipe(Layer.provide(ManagedPolicy.layerTest()))),
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, ntfy.client)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-rtc-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodePlatformCrypto.layer)),
  );
  const logger = Logger.layer([
    Logger.make(({ message }) => {
      const [text, attributes] = message as ReadonlyArray<unknown>;
      if (text === "RTC signaling dropped a message") {
        Queue.offerUnsafe(drops, (attributes as { reason: string }).reason);
      }
    }),
  ]);
  return {
    ntfy,
    peersBuilt: () => peersBuilt,
    mdnsModes,
    peersClosed,
    served,
    httpServed,
    httpEnded,
    transport,
    routeEnds,
    /** Every pending peer that never connects times out. */
    giveUpUnanswered: Deferred.succeed(unansweredGiveUp, undefined),
    route,
    layer: Layer.mergeAll(layer, logger, Layer.succeed(References.MinimumLogLevel, "Debug")),
    awaitDrop: (reason: string) =>
      Effect.gen(function* () {
        while ((yield* Queue.take(drops)) !== reason) {}
      }).pipe(Effect.timeout("5 seconds")),
  };
});

type Harness = Effect.Success<typeof makeHarness>;

/** Starts signaling and waits until it reads its (empty) mailbox set. */
const start = Effect.fn("test.start")(function* (harness: Harness) {
  const signaling = yield* RtcSignaling.RtcSignaling;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  yield* settings.start;
  yield* settings.updateSettings(RTC_SETTINGS);
  yield* Effect.forkScoped(signaling.run(harness.route));
  yield* signaling.status.pipe(
    Stream.filter((status) => status.subscription === "live"),
    Stream.runHead,
    Effect.timeout("5 seconds"),
  );
  return signaling;
});

/** A new link, with the environment as a client pins it from the link alone. */
const newLink = Effect.fn("test.newLink")(function* () {
  const signaling = yield* RtcSignaling.RtcSignaling;
  const { url } = yield* signaling.createPairingLink({});
  const parsed = parseRtcPairingLink(url);
  if (parsed._tag !== "Valid") return assert.fail(`not a valid link: ${parsed._tag}`);
  return {
    ...parsed.fragment,
    environment: { env: parsed.fragment.env, keys: parsed.keys },
  };
});

/** Subscribes to a fresh reply topic, publishes `frame` to `mailbox`, returns the first reply. */
const exchange = Effect.fn("test.exchange")(function* (
  mailbox: string,
  frame: (reply: string) => Effect.Effect<Uint8Array, RtcMessageError>,
) {
  const reply = newReplyTopic();
  const replies = yield* subscribe(ANONYMOUS, [reply]);
  yield* publish(ANONYMOUS, mailbox, yield* frame(reply));
  return Option.getOrThrow(
    Option.flatten(yield* Stream.runHead(replies).pipe(Effect.timeoutOption("5 seconds"))),
  ).frame;
}, Effect.scoped);

const pairOffer = Effect.fn("test.pairOffer")(function* (input: {
  readonly link: RtcPairingLinkFragment;
  readonly client: RtcKeys;
  readonly environment: { readonly env: EnvironmentId; readonly keys: VerifiedRtcPublicKeys };
  readonly reply: string;
  readonly code?: string;
  readonly iat?: number;
  readonly nonce?: string;
  readonly query?: string;
  readonly sdp?: string;
}) {
  return yield* sealMessage({
    payload: {
      v: 1,
      typ: "pair-offer",
      env: input.environment.env,
      kid: input.client.kid,
      iat: input.iat ?? (yield* Clock.currentTimeMillis),
      nonce: input.nonce ?? randomId(),
      sdp: input.sdp ?? "v=0\r\noffer",
      reply: input.reply as never,
      query: input.query ?? COMPATIBLE_QUERY,
      keys: input.client.publicKeys,
    },
    sender: input.client,
    recipient: input.environment.keys,
    pairingCode: input.code ?? input.link.token,
  });
});

const environmentKeys = (link: Effect.Success<ReturnType<typeof newLink>>) =>
  Effect.succeed(link.environment);

const unspentLinks = Effect.flatMap(EnvironmentAuth.EnvironmentAuth, (auth) =>
  Effect.map(auth.listRtcPairingLinks(), (links) => links.length),
);

/** Pairs a new device over a fresh link and returns what it needs to reconnect. */
const pairDevice = Effect.fn("test.pairDevice")(function* (harness: Harness) {
  const link = yield* newLink();
  const environment = yield* environmentKeys(link);
  const client = yield* generateRtcKeys();
  const answerFrame = yield* exchange(link.mb, (reply) =>
    pairOffer({ link, client, environment, reply }),
  );
  const answer = yield* openVerified({
    frame: answerFrame,
    environmentId: environment.env,
    typ: "pair-answer",
    recipient: client.kem,
    pairingCode: link.token,
    signer: environment.keys,
  });
  yield* Queue.take(harness.served);
  return { client, environment, mb: (answer as { readonly mb: string }).mb };
});

const offer = Effect.fn("test.offer")(function* (
  device: Effect.Success<ReturnType<typeof pairDevice>>,
  reply: string,
  sdp = "v=0\r\noffer",
) {
  return yield* sealMessage({
    payload: {
      v: 1,
      typ: "offer",
      env: device.environment.env,
      kid: device.client.kid,
      iat: yield* Clock.currentTimeMillis,
      nonce: randomId(),
      sdp,
      reply: reply as never,
      query: COMPATIBLE_QUERY,
    },
    sender: device.client,
    recipient: device.environment.keys,
  });
});

describe("RtcSignaling", () => {
  it.live(
    "pairs over a link, reconnects on the device mailbox, and closes peers when the route ends",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          yield* start(harness);
          const link = yield* newLink();
          const environment = yield* environmentKeys(link);
          const client = yield* generateRtcKeys();

          const answerFrame = yield* exchange(link.mb, (reply) =>
            pairOffer({ link, client, environment, reply }),
          );
          const answer = yield* openVerified({
            frame: answerFrame,
            environmentId: environment.env,
            typ: "pair-answer",
            recipient: client.kem,
            pairingCode: link.token,
            signer: environment.keys,
          });
          assert.ok("mb" in answer && answer.sdp === "v=0\r\nanswer");
          assert.strictEqual(answer.name, "Build box");
          assert.strictEqual("stun" in answer && answer.stun, "stun:stun.example:3478");
          assert.deepStrictEqual(answer.srv.op, ORCHESTRATION_PROTOCOL_VERSION);
          const paired = yield* Queue.take(harness.served);
          assert.strictEqual(paired.proofKeyThumbprint, client.kid);
          assert.strictEqual(yield* unspentLinks, 0);

          // The setting applies to the next offer, without restarting signaling.
          yield* (yield* ServerSettingsService.ServerSettingsService).updateSettings({
            rtcResolveMdns: false,
          });
          const reconnect = yield* exchange((answer as { mb: string }).mb, (reply) =>
            Effect.flatMap(Clock.currentTimeMillis, (iat) =>
              sealMessage({
                payload: {
                  v: 1,
                  typ: "offer",
                  env: environment.env,
                  kid: client.kid,
                  iat,
                  nonce: randomId(),
                  sdp: "v=0\r\noffer",
                  reply: reply as never,
                  query: COMPATIBLE_QUERY,
                },
                sender: client,
                recipient: environment.keys,
              }),
            ),
          );
          const resumed = yield* openVerified({
            frame: reconnect,
            environmentId: environment.env,
            typ: "answer",
            recipient: client.kem,
            signer: environment.keys,
          });
          assert.strictEqual(resumed.typ, "answer");
          assert.strictEqual("stun" in resumed && resumed.stun, "stun:stun.example:3478");
          assert.strictEqual((yield* Queue.take(harness.served)).sessionId, paired.sessionId);
          assert.deepStrictEqual(harness.mdnsModes, ["query-only", "off"]);

          // Each peer's "http" channel is served as its session, in the peer's scope.
          assert.deepStrictEqual(
            [yield* Queue.take(harness.httpServed), yield* Queue.take(harness.httpServed)],
            [paired.sessionId, paired.sessionId],
          );

          yield* Deferred.succeed(harness.routeEnds, undefined);
          const closed = [
            yield* Queue.take(harness.peersClosed),
            yield* Queue.take(harness.peersClosed),
          ];
          assert.deepStrictEqual(
            closed.map((channel) => channel.readyState),
            ["closed", "closed"],
          );
          assert.deepStrictEqual(
            [yield* Queue.take(harness.httpEnded), yield* Queue.take(harness.httpEnded)],
            [paired.sessionId, paired.sessionId],
          );
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "drops pair-offers with a wrong code, a stale iat, a replayed nonce or a spent code",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          yield* start(harness);
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const link = yield* newLink();
          const environment = yield* environmentKeys(link);
          const client = yield* generateRtcKeys();
          const reply = newReplyTopic();
          const send = (frame: Uint8Array) => publish(ANONYMOUS, link.mb, frame);

          yield* send(yield* pairOffer({ link, client, environment, reply, code: "ABCDEFGHJKLM" }));
          yield* harness.awaitDrop("unopened");
          const stale = (yield* Clock.currentTimeMillis) - 61_000;
          yield* send(yield* pairOffer({ link, client, environment, reply, iat: stale }));
          yield* harness.awaitDrop("stale");
          assert.strictEqual(yield* unspentLinks, 1);

          // Both arrive before the spent link's mailbox leaves the set: only one may pair.
          const first = yield* pairOffer({ link, client, environment, reply });
          const second = yield* pairOffer({ link, client, environment, reply });
          yield* send(first);
          yield* send(first);
          yield* send(second);
          yield* harness.awaitDrop("replay");
          yield* harness.awaitDrop("pairing invalid_credential");
          yield* Queue.take(harness.served);
          assert.strictEqual((yield* auth.listRtcDevices()).length, 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "publishes nothing for frames on a pairing mailbox that are not its sealed pair-offer",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          yield* start(harness);
          const link = yield* newLink();
          const environment = yield* environmentKeys(link);
          const client = yield* generateRtcKeys();
          const reply = newReplyTopic();
          const send = (frame: Uint8Array) => publish(ANONYMOUS, link.mb, frame);
          const before = harness.ntfy.published().length;

          yield* send(Uint8Array.from([0x01, ...crypto.getRandomValues(new Uint8Array(400))]));
          yield* send(yield* pairOffer({ link, client, environment, reply, code: "ABCDEFGHJKLM" }));
          // A device's reconnect offer (base mode) is not read on a pairing mailbox.
          yield* send(
            yield* sealMessage({
              payload: {
                v: 1,
                typ: "offer",
                env: environment.env,
                kid: client.kid,
                iat: yield* Clock.currentTimeMillis,
                nonce: randomId(),
                sdp: "v=0\r\noffer",
                reply,
                query: COMPATIBLE_QUERY,
              },
              sender: client,
              recipient: environment.keys,
            }),
          );
          for (let index = 0; index < 3; index++) yield* harness.awaitDrop("unopened");

          assert.deepStrictEqual(harness.ntfy.published().slice(before), [
            link.mb,
            link.mb,
            link.mb,
          ]);
          assert.strictEqual(yield* unspentLinks, 1);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live("refuses an incompatible client with a sealed answer before spending the code", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* start(harness);
        const link = yield* newLink();
        const environment = yield* environmentKeys(link);
        const client = yield* generateRtcKeys();
        const refusal = yield* exchange(link.mb, (reply) =>
          pairOffer({
            link,
            client,
            environment,
            reply,
            query: `${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=0`,
          }),
        );
        const opened = yield* openVerified({
          frame: refusal,
          environmentId: environment.env,
          typ: "pair-answer",
          recipient: client.kem,
          pairingCode: link.token,
          signer: environment.keys,
        });
        assert.deepStrictEqual(
          { error: "error" in opened ? opened.error : undefined, sdp: opened.sdp },
          { error: "orchestration_protocol_incompatible", sdp: "" },
        );
        assert.strictEqual(yield* unspentLinks, 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("turning RTC off closes live channels and stops reading mailboxes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const signaling = yield* start(harness);
        const link = yield* newLink();
        const environment = yield* environmentKeys(link);
        const client = yield* generateRtcKeys();
        yield* exchange(link.mb, (reply) => pairOffer({ link, client, environment, reply }));
        yield* Queue.take(harness.served);

        const settings = yield* ServerSettingsService.ServerSettingsService;
        yield* settings.updateSettings({ rtcRemoteAccessEnabled: false });
        assert.strictEqual((yield* Queue.take(harness.peersClosed)).readyState, "closed");
        const off = yield* signaling.status.pipe(
          Stream.filter((status) => !status.enabled && status.liveChannels === 0),
          Stream.runHead,
          Effect.timeout("5 seconds"),
        );
        assert.strictEqual(Option.getOrThrow(off).subscription, "off");
        assert.strictEqual(harness.ntfy.subscriptions(), 0);
        const refused = yield* Effect.flip(signaling.createPairingLink({}));
        assert.strictEqual(refused.reason, "not_enabled");
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live(
    "a starting or unavailable transport refuses pairing links, and ntfy events never clear it",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* SubscriptionRef.set(harness.transport, "starting");
        yield* Effect.gen(function* () {
          const signaling = yield* start(harness);
          assert.deepInclude(Option.getOrThrow(yield* Stream.runHead(signaling.status)), {
            transportUnavailable: false,
            transportStarting: true,
          });
          assert.strictEqual(
            (yield* Effect.flip(signaling.createPairingLink({}))).reason,
            "unavailable",
          );
          yield* SubscriptionRef.set(harness.transport, "unavailable");
          const refused = yield* Effect.flip(signaling.createPairingLink({}));
          assert.strictEqual(refused.reason, "unavailable");
          assert.strictEqual(yield* unspentLinks, 0);
          // A new mailbox resubscribes, and the subscription opens again.
          yield* SubscriptionRef.set(harness.transport, "ok");
          const link = yield* newLink();
          yield* SubscriptionRef.set(harness.transport, "unavailable");
          yield* publish(ANONYMOUS, link.mb, Uint8Array.from([0x01, 0x02]));
          yield* harness.awaitDrop("unopened");
          const current = yield* Stream.runHead(signaling.status);
          assert.deepInclude(Option.getOrThrow(current), {
            subscription: "live",
            mailboxes: 1,
            transportUnavailable: true,
          });
          yield* SubscriptionRef.set(harness.transport, "ok");
          const after = Option.getOrThrow(yield* Stream.runHead(signaling.status));
          assert.isFalse(after.transportUnavailable);
          assert.notProperty(after, "transportStarting");
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live("spends a pairing code only for an answer it can send", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* start(harness);
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const link = yield* newLink();
        const environment = yield* environmentKeys(link);
        const client = yield* generateRtcKeys();
        const send = (frame: Uint8Array) => publish(ANONYMOUS, link.mb, frame);

        const reply = newReplyTopic();
        yield* send(yield* pairOffer({ link, client, environment, reply, sdp: REJECTED_SDP }));
        yield* harness.awaitDrop("peer answer failed");
        assert.strictEqual(yield* unspentLinks, 1);

        // Past the spend, a failure takes the new device back out.
        const unreachable = newReplyTopic();
        harness.ntfy.failPublishesTo(unreachable);
        yield* send(yield* pairOffer({ link, client, environment, reply: unreachable }));
        yield* harness.awaitDrop("answer publish protocol");
        assert.strictEqual(yield* unspentLinks, 0);
        assert.strictEqual((yield* auth.listRtcDevices()).length, 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live("a pairing holds its pending slot while it waits for the device mailbox", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* start(harness);
        const devices = [];
        for (let index = 0; index < 4; index++) devices.push(yield* pairDevice(harness));
        // Pairing channels end; reconnects that never connect fill all but one pending slot.
        yield* Deferred.succeed(harness.routeEnds, undefined);
        for (let index = 0; index < 15; index++) {
          const device = devices[index % 4]!;
          yield* exchange(device.mb, (reply) => offer(device, reply, UNANSWERED_SDP));
        }

        const link = yield* newLink();
        const environment = yield* environmentKeys(link);
        const client = yield* generateRtcKeys();
        const reply = newReplyTopic();
        const replies = yield* subscribe(ANONYMOUS, [reply]);
        const held = harness.ntfy.holdNextOpen();
        yield* publish(ANONYMOUS, link.mb, yield* pairOffer({ link, client, environment, reply }));
        yield* held.requested;
        yield* publish(ANONYMOUS, devices[3]!.mb, yield* offer(devices[3]!, newReplyTopic()));
        yield* harness.awaitDrop("busy");
        yield* held.release;
        const answer = yield* Stream.runHead(replies).pipe(Effect.timeoutOption("5 seconds"));
        assert.ok(Option.isSome(Option.flatten(answer)));
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.live("answers a resent pair-offer once a busy environment has room again", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        yield* start(harness);
        const devices = [];
        for (let index = 0; index < 4; index++) devices.push(yield* pairDevice(harness));
        yield* Deferred.succeed(harness.routeEnds, undefined);
        for (let index = 0; index < 16; index++) {
          const device = devices[index % 4]!;
          yield* exchange(device.mb, (reply) => offer(device, reply, UNANSWERED_SDP));
        }

        const link = yield* newLink();
        const environment = yield* environmentKeys(link);
        const client = yield* generateRtcKeys();
        const reply = newReplyTopic();
        const replies = yield* subscribe(ANONYMOUS, [reply]);
        // The client resends the very same frame, nonce included.
        const frame = yield* pairOffer({ link, client, environment, reply });
        yield* publish(ANONYMOUS, link.mb, frame);
        yield* harness.awaitDrop("busy");
        yield* harness.giveUpUnanswered;
        for (let index = 0; index < 16; index++) yield* harness.awaitDrop("peer connect timeout");
        yield* publish(ANONYMOUS, link.mb, frame);
        const answer = yield* Stream.runHead(replies).pipe(Effect.timeoutOption("5 seconds"));
        assert.ok(Option.isSome(Option.flatten(answer)));
      }).pipe(Effect.scoped, Effect.provide(harness.layer));
    }),
  );

  it.live("clearing the ntfy token closes live channels like turning RTC off", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const signaling = yield* start(harness);
        yield* pairDevice(harness);
        const settings = yield* ServerSettingsService.ServerSettingsService;
        yield* settings.updateSettings({ rtcSignaling: { ntfyToken: "" } });
        const closed = yield* Queue.take(harness.peersClosed).pipe(Effect.timeout("5 seconds"));
        assert.strictEqual(closed.readyState, "closed");
        const unconfigured = yield* signaling.status.pipe(
          Stream.filter((status) => !status.configured && status.liveChannels === 0),
          Stream.runHead,
          Effect.timeout("5 seconds"),
        );
        assert.strictEqual(Option.getOrThrow(unconfigured).enabled, true);
        assert.strictEqual(harness.ntfy.subscriptions(), 0);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.live(
    "the settings service keeps the topic prefix while a paired device is live, and a new prefix revokes unused links",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          yield* start(harness);
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const settings = yield* ServerSettingsService.ServerSettingsService;
          const change = (topicPrefix: string) =>
            settings.updateSettings({ rtcSignaling: { topicPrefix } });
          yield* pairDevice(harness);
          yield* change("prefix");
          for (const topicPrefix of ["office", ""]) {
            assert.include(yield* Effect.flip(change(topicPrefix)), {
              _tag: "ServerSettingsError",
              operation: "change-rtc-topic-prefix",
            });
          }
          const [device] = yield* auth.listRtcDevices();
          yield* auth.revokeClient(device!.sessionId);
          yield* newLink();
          const removed = yield* Queue.unbounded<string>();
          yield* (yield* PairingGrantStore.PairingGrantStore).streamChanges.pipe(
            Stream.runForEach((event) =>
              event.type === "pairingLinkRemoved" ? Queue.offer(removed, event.id) : Effect.void,
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* change("office");
          // Its URL names the pairing mailbox under the old prefix.
          yield* Queue.take(removed);
          assert.strictEqual(yield* unspentLinks, 0);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.live(
    "answers a revoked device's verified offers with a capped refusal and builds no peer",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness;
        yield* Effect.gen(function* () {
          yield* start(harness);
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const device = yield* pairDevice(harness);
          const [record] = yield* auth.listRtcDevices();
          yield* auth.revokeClient(record!.sessionId);
          // Creating a link re-reads the mailboxes after the revocation.
          yield* newLink();
          const peersBefore = harness.peersBuilt();
          const reply = newReplyTopic();
          const send = (frame: Uint8Array) => publish(ANONYMOUS, device.mb, frame);

          const impostor = yield* generateRtcKeys();
          yield* send(yield* offer({ ...device, client: impostor }, reply));
          yield* harness.awaitDrop("signature");

          const refusals = [];
          for (let index = 0; index < 3; index++) {
            const frame = yield* exchange(device.mb, (to) => offer(device, to));
            refusals.push(
              yield* openVerified({
                frame,
                environmentId: device.environment.env,
                typ: "answer",
                recipient: device.client.kem,
                signer: device.environment.keys,
              }),
            );
          }
          assert.deepStrictEqual(
            refusals.map((opened) => ({
              error: "error" in opened ? opened.error : undefined,
              sdp: opened.sdp,
            })),
            Array.from({ length: 3 }, () => ({ error: "revoked", sdp: "" })),
          );

          // Past its cap the device's offers aren't recorded, so it can't fill the replay window:
          // the same frame twice is dropped for the cap both times, never as a replay.
          const replayed = yield* offer(device, reply);
          yield* send(replayed);
          yield* harness.awaitDrop("revoked reply cap");
          yield* send(replayed);
          yield* harness.awaitDrop("revoked reply cap");
          assert.notInclude(harness.ntfy.published(), reply);
          assert.strictEqual(harness.peersBuilt(), peersBefore);
          yield* pairDevice(harness);
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it("caps revoked replies per device and overall", () => {
    const budget = RtcSignaling.makeReplyBudget();
    const hour = 3_600_000;
    for (let index = 0; index < 3; index++) assert.isTrue(budget.take("a", 0));
    assert.isFalse(budget.take("a", 23 * hour));
    assert.isTrue(budget.take("a", 24 * hour));
    for (let index = 0; index < 29; index++) assert.isTrue(budget.take(`d${index}`, 24 * hour));
    assert.isFalse(budget.take("fresh", 24 * hour + 1));
    assert.isTrue(budget.take("fresh", 25 * hour));
  });

  it.live("a signaling test stops at ntfy's first 429 and reports the rate limit", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness;
      yield* Effect.gen(function* () {
        const signaling = yield* start(harness);
        harness.ntfy.rateLimit();
        const before = harness.ntfy.requests();
        const error = yield* Effect.flip(signaling.testSignaling());
        assert.strictEqual(error.category, "rate_limited");
        assert.strictEqual(harness.ntfy.requests() - before, 1);
      }).pipe(Effect.provide(harness.layer));
    }),
  );
});
