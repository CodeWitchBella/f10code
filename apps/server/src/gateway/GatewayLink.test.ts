import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import packageJson from "../../package.json" with { type: "json" };
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { RtcHttpChannel } from "../rtc/RtcHttpChannel.ts";
import { rtcWsSession } from "../rtc/RtcWsRequest.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ShutdownSaveListeners } from "../shutdownSave.ts";
import * as GatewayHookChannel from "./GatewayHookChannel.ts";
import * as GatewayGuests from "./GatewayGuests.ts";
import * as GatewayLink from "./GatewayLink.ts";
import * as GatewaySessions from "./GatewaySessions.ts";
import {
  type FakeGateway,
  guestIdentity,
  identity,
  jsonOf,
  makeFakeGateway,
} from "./GatewayLink.testkit.ts";
import {
  LINK_PROTOCOL,
  T_CLOSE,
  T_DATA_BIN,
  T_DATA_TEXT,
  T_HELLO,
  T_INFO,
  T_REVOKE,
  T_REVOKE_GUEST,
  T_REVOKE_GUEST_LINK,
  T_REVOKE_OTHERS,
  T_STAGE_UPDATE,
} from "./linkFrames.ts";

const SCOPES = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

const layerEnvironment = Layer.mergeAll(
  ServerEnvironment.layerIdentity,
  ServerSettings.layerTest({ environmentName: " Test box " }),
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-link-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** Channels refused before serving must never reach a route. */
const unusedRoute: GatewayLink.ServeRpc = () => Effect.die("route reached");

interface Linked {
  readonly fake: FakeGateway;
  readonly ended: Deferred.Deferred<GatewayLink.LinkEnd>;
  readonly sessions: GatewaySessions.GatewaySessions["Service"];
  readonly guests: GatewayGuests.GatewayGuests["Service"];
  readonly webhooks: GatewayLink.GatewayLink["Service"]["webhooks"];
  /** Starts serving; `http` stands in for the router on "http" channels. */
  readonly run: (
    route: GatewayLink.ServeRpc,
    http?: (channel: DataChannelLike) => Effect.Effect<void, never, Scope.Scope>,
    hook?: Effect.Success<typeof GatewayHookChannel.make>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

const withLink = <A, E>(
  body: (linked: Linked) => Effect.Effect<A, E, Scope.Scope>,
  options: Pick<Partial<GatewayLink.GatewayLinkOptions>, "packaged" | "updateGateway"> = {},
) =>
  Effect.gen(function* () {
    const fake = yield* makeFakeGateway;
    const ended = yield* Deferred.make<GatewayLink.LinkEnd>();
    return yield* Effect.gen(function* () {
      const link = yield* GatewayLink.GatewayLink;
      const sessions = yield* GatewaySessions.GatewaySessions;
      return yield* body({
        fake,
        ended,
        sessions,
        guests: yield* GatewayGuests.GatewayGuests,
        webhooks: link.webhooks,
        run: (route, http, hook) =>
          Effect.asVoid(
            Effect.forkScoped(
              link.run(route).pipe(
                Effect.provideService(RtcHttpChannel, {
                  serve: (channel) =>
                    http === undefined ? Effect.sync(() => channel.close()) : http(channel),
                }),
                hook === undefined
                  ? Function.identity
                  : Effect.provideService(GatewayHookChannel.GatewayHookChannel, hook),
              ),
            ),
          ),
      });
    }).pipe(
      Effect.provide(
        GatewayLink.layerSocket(fake.node, {
          packaged: false,
          ...options,
          onEnd: (end) => Deferred.succeed(ended, end).pipe(Effect.asVoid),
        }).pipe(
          Layer.provideMerge(Layer.merge(GatewaySessions.layer, GatewayGuests.layer)),
          Layer.provide(layerEnvironment),
        ),
      ),
    );
  }).pipe(Effect.scoped);

describe("GatewayLink", () => {
  it.effect("serves an rpc channel as its OPEN identity until the gateway revokes it", () =>
    withLink(({ fake, sessions, run }) =>
      Effect.gen(function* () {
        const served = yield* Deferred.make<{
          readonly search: string;
          readonly session: EnvironmentAuth.AuthenticatedSession;
        }>();
        yield* run((request) =>
          Effect.gen(function* () {
            const session = rtcWsSession(request)!;
            const { search } = new URL(request.url, "http://rtc.invalid");
            yield* Deferred.succeed(served, { search, session });
            yield* sessions.awaitInvalidation(session.sessionId);
          }),
        );
        const hello = jsonOf(yield* fake.next(T_HELLO)) as Record<string, unknown>;
        assert.deepStrictEqual(
          { ...hello, environmentId: typeof hello.environmentId },
          {
            proto: [1, 3],
            server: packageJson.version,
            op: ORCHESTRATION_PROTOCOL_VERSION,
            environmentId: "string",
            name: "Test box",
          },
        );
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        fake.sessions([identity("phone", SCOPES, now)]);
        fake.open(1, {
          peer: 7,
          kind: "rpc",
          identity: identity("phone", [AuthOrchestrationReadScope], now),
          query: `${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=2&token=leak&clientSurface=web`,
        });

        const { search, session } = yield* Deferred.await(served);
        // Only the parameters /ws reads; the scopes are the OPEN's, narrower than SESSIONS'.
        assert.strictEqual(search, `?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=2&clientSurface=web`);
        assert.deepStrictEqual(
          { sessionId: session.sessionId, scopes: session.scopes, kid: session.proofKeyThumbprint },
          {
            sessionId: AuthSessionId.make("phone"),
            scopes: [AuthOrchestrationReadScope],
            kid: "rtc1:phone",
          },
        );

        fake.revoked("phone");
        // The route ended with the session, so Node closes the channel itself.
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);
        assert.isTrue(Option.isNone(yield* sessions.currentGrant(AuthSessionId.make("phone"))));
      }),
    ),
  );

  it.effect("closes a device's fullest connection once its connections queue too much", () =>
    withLink(({ fake, run }) =>
      Effect.gen(function* () {
        const filled = yield* Queue.unbounded<string>();
        yield* run((request) =>
          Effect.gen(function* () {
            const socket = yield* request.upgrade;
            yield* socket.reader;
            const { write } = yield* socket.writer;
            const mib = new URL(request.url, "http://rtc.invalid").searchParams.get("clientOs")!;
            for (let i = 0; i < Number(mib); i++) yield* write("x".repeat(1024 * 1024));
            yield* Queue.offer(filled, mib);
            return yield* Effect.never;
          }).pipe(Effect.scoped, Effect.orDie),
        );
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        const open = (chan: number, id: string, mib: number, local = false) => {
          fake.open(chan, {
            peer: chan,
            kind: "rpc",
            identity: { ...identity(id, SCOPES, now), local },
            query: `clientOs=${mib}`,
          });
          return Queue.take(filled);
        };
        yield* open(1, "window", 70, true);
        yield* open(2, "phone", 40);
        yield* open(3, "tablet", 40);
        yield* open(4, "phone", 30);
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 2);
        // The phone's budget is free again.
        yield* open(5, "phone", 20);
        yield* open(6, "phone", 20);
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 4);
      }),
    ),
  );

  it.effect("ends and limits a connection that its route doesn't read yet", () =>
    withLink(({ fake, run }) =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<string>();
        yield* run((request) =>
          Effect.gen(function* () {
            const name = new URL(request.url, "http://rtc.invalid").searchParams.get("clientOs")!;
            if (name === "read") {
              const { pull } = yield* (yield* request.upgrade).reader;
              yield* Queue.offer(events, "read ready");
              yield* Effect.forever(pull).pipe(Effect.ignore);
              return yield* Queue.offer(events, "read finished");
            }
            yield* Queue.offer(events, `${name} ready`);
            return yield* Effect.never;
          }).pipe(
            Effect.onInterrupt(() => Queue.offer(events, "interrupted")),
            Effect.scoped,
            Effect.orDie,
          ),
        );
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        const open = (chan: number, name: string) => {
          fake.open(chan, {
            peer: chan,
            kind: "rpc",
            identity: identity("phone", SCOPES, now),
            query: `clientOs=${name}`,
          });
          return Queue.take(events);
        };
        yield* open(1, "unread");
        fake.closePeer(1);
        assert.strictEqual(yield* Queue.take(events), "interrupted");

        // One that is read ends by itself, and what it was sent doesn't count.
        yield* open(2, "read");
        yield* open(3, "unread");
        const part = "\u001f".padEnd(256 * 1024, "x");
        for (let sent = 0; sent < 65 * 4; sent++) fake.data(2, part);
        for (let sent = 0; sent < 65 * 4; sent++) fake.data(3, part);
        assert.strictEqual(yield* Queue.take(events), "interrupted");
        fake.closePeer(2);
        assert.strictEqual(yield* Queue.take(events), "read finished");
        while ((yield* fake.next(T_CLOSE)).chan !== 3) {
          // Channel 1's.
        }
      }),
    ),
  );

  it.effect("serves a guest its http channel, lists guests and takes their revocations", () =>
    withLink(({ fake, ended, guests, sessions, run }) =>
      Effect.gen(function* () {
        const served = yield* Deferred.make<void>();
        yield* run(unusedRoute, () =>
          Deferred.succeed(served, undefined).pipe(Effect.andThen(Effect.never)),
        );
        yield* fake.next(T_HELLO);
        const now = yield* Clock.currentTimeMillis;
        const shareId = RtcGuestShareId.make("g".repeat(22));
        const listed = [{ shareId, linkOpen: true, expiresAt: now + 1000 }];
        assert.isUndefined(yield* SubscriptionRef.get(guests.guests));
        fake.hello();
        fake.guests(listed);
        fake.open(1, { peer: 1, kind: "http", identity: guestIdentity("browser", shareId, now) });
        yield* Deferred.await(served);
        assert.deepStrictEqual(yield* SubscriptionRef.get(guests.guests), listed);

        const link = yield* Effect.forkChild(guests.revokeLink(shareId));
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE_GUEST_LINK)), { shareId });
        fake.narrowed(true);
        yield* Fiber.join(link);
        const guest = yield* Effect.forkChild(Effect.flip(guests.revoke(shareId)));
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE_GUEST)), { shareId });
        fake.guests([]);
        fake.narrowed(false);
        assert.strictEqual((yield* Fiber.join(guest))._tag, "GatewayRevocationUnsavedError");
        assert.deepStrictEqual(yield* SubscriptionRef.get(guests.guests), []);
        // Its channel ends as any session's does.
        yield* sessions.end(AuthSessionId.make("browser"));
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);

        // A guest gets no rpc channel; a gateway that opens one is broken.
        fake.open(2, { peer: 1, kind: "rpc", identity: guestIdentity("other", shareId, now) });
        assert.strictEqual((yield* Deferred.await(ended))._tag, "Fault");
      }),
    ),
  );

  it.effect("knows a gateway older than guest links has no guests, and tells it of none", () =>
    withLink(({ fake, ended, guests, sessions, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute, () => Effect.die("http reached"));
        yield* fake.next(T_HELLO);
        fake.hello({ proto: 2 });
        const shareId = RtcGuestShareId.make("g".repeat(22));
        const known = SubscriptionRef.changes(guests.guests).pipe(
          Stream.filter((listed) => listed !== undefined),
          Stream.runHead,
        );
        assert.deepStrictEqual(Option.getOrThrow(yield* known), []);
        yield* guests.revoke(shareId);
        yield* guests.revokeLink(shareId);
        yield* Effect.forkChild(sessions.revokeOthers(AuthSessionId.make("laptop")));
        // Neither was sent before this.
        assert.strictEqual((yield* fake.take).type, T_REVOKE_OTHERS);

        const now = yield* Clock.currentTimeMillis;
        fake.open(1, { peer: 1, kind: "http", identity: guestIdentity("browser", shareId, now) });
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);
        fake.guests([]);
        assert.strictEqual((yield* Deferred.await(ended))._tag, "Fault");
      }),
    ),
  );

  it.effect("closes channels with no identity or no scopes, and webhook channels with one", () =>
    withLink(({ fake, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute, () => Effect.die("http reached"), {
          serve: () => Effect.die("hook reached"),
        });
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        fake.open(1, { peer: 1, kind: "rpc", identity: identity("empty", [], now) });
        fake.open(2, { peer: 1, kind: "http" });
        fake.open(3, { peer: 2, kind: "hook", identity: identity("phone", SCOPES, now) });
        const closed = [
          yield* fake.next(T_CLOSE),
          yield* fake.next(T_CLOSE),
          yield* fake.next(T_CLOSE),
        ];
        assert.deepStrictEqual(
          closed.map((frame) => frame.chan),
          [1, 2, 3],
        );
      }),
    ),
  );

  it.effect("runs a delivery through the router, and nothing but the webhook route", () =>
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "POST",
        "/api/hooks/:hookId/:token",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const body = new Uint8Array(yield* Effect.orDie(request.arrayBuffer));
          return HttpServerResponse.jsonUnsafe(
            { url: request.url, event: request.headers["x-event"], bytes: [...body] },
            { status: 429, headers: { "retry-after": "60" } },
          );
        }),
      );
      yield* router.add("GET", "/api/secret", Effect.die("reached"));
      const hook = yield* GatewayHookChannel.make;
      yield* withLink(({ fake, run }) =>
        Effect.gen(function* () {
          yield* run(unusedRoute, undefined, hook);
          fake.hello();
          const head = {
            method: "POST",
            path: "/api/hooks/aWQ/tok",
            query: "a=%20b",
            headers: [["x-event", "push"]],
            bodyBytes: 3,
          };
          fake.open(1, { peer: 0, kind: "hook" });
          fake.data(1, JSON.stringify(head));
          fake.data(1, Uint8Array.of(0, 255));
          fake.data(1, Uint8Array.of(10));
          const { status, headers } = jsonOf(yield* fake.next(T_DATA_TEXT)) as {
            readonly status: number;
            readonly headers: ReadonlyArray<readonly [string, string]>;
          };
          assert.deepStrictEqual([status, new Map(headers).get("retry-after")], [429, "60"]);
          assert.deepStrictEqual(jsonOf(yield* fake.next(T_DATA_BIN)), {
            url: "/api/hooks/aWQ/tok?a=%20b",
            event: "push",
            bytes: [0, 255, 10],
          });
          assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);

          const refused = [
            { ...head, method: "GET", path: "/api/secret", bodyBytes: 0 },
            { ...head, path: "/api/hooks/../secret" },
            { ...head, path: "/api/hooks/aWQ/tok/more" },
            { ...head, bodyBytes: 1024 * 1024 + 1 },
          ];
          for (const [index, wrong] of refused.entries()) {
            fake.open(index + 2, { peer: 0, kind: "hook" });
            fake.data(index + 2, JSON.stringify(wrong));
            // CLOSE with no answer before it.
            assert.strictEqual((yield* fake.take).type, T_CLOSE);
          }
        }),
      );
    }).pipe(Effect.provide(HttpRouter.layer)),
  );

  it.effect("knows where webhooks are taken from each STATUS", () =>
    withLink(({ fake, run, webhooks }) =>
      Effect.gen(function* () {
        assert.isNull(yield* SubscriptionRef.get(webhooks));
        const seen = yield* SubscriptionRef.changes(webhooks).pipe(
          Stream.drop(1),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* run(unusedRoute);
        fake.hello();
        const status = { remote: "off", fence: "none", warnings: [] } as const;
        const listening = { url: "http://127.0.0.1:8787", public: false };
        fake.status({ ...status, webhooks: listening });
        fake.status(status);
        assert.deepStrictEqual(yield* Fiber.join(seen), [listening, null]);
      }),
    ),
  );

  it.effect("counts a channel's buffered bytes until the gateway credits them", () =>
    withLink(({ fake, ended, run }) =>
      Effect.gen(function* () {
        const opened = yield* Queue.unbounded<DataChannelLike>();
        yield* run(unusedRoute, (channel) =>
          Queue.offer(opened, channel).pipe(Effect.andThen(Effect.never)),
        );
        fake.hello();
        fake.open(4, {
          peer: 1,
          kind: "http",
          identity: identity("laptop", SCOPES, yield* Clock.currentTimeMillis),
        });
        const channel = yield* Queue.take(opened);
        const low = yield* Deferred.make<void>();
        channel.bufferedAmountLowThreshold = 64 * 1024;
        channel.addEventListener("bufferedamountlow", () => Deferred.doneUnsafe(low, Effect.void));

        channel.send(new Uint8Array(100 * 1024));
        channel.send(new Uint8Array(100 * 1024));
        assert.strictEqual(channel.bufferedAmount, 200 * 1024);
        assert.strictEqual((yield* fake.next(T_DATA_BIN)).payload.byteLength, 100 * 1024);
        assert.throws(() => channel.send(new Uint8Array(256 * 1024 + 1)));

        fake.credit(4, 100 * 1024);
        fake.credit(4, 50 * 1024);
        yield* Deferred.await(low);
        assert.strictEqual(channel.bufferedAmount, 50 * 1024);

        // A client that acknowledges nothing loses its channel; the link and other channels go on.
        fake.open(5, {
          peer: 2,
          kind: "http",
          identity: identity("phone", SCOPES, yield* Clock.currentTimeMillis),
        });
        const stuck = yield* Queue.take(opened);
        const frame = new Uint8Array(256 * 1024);
        for (let sent = 0; sent < 8; sent++) stuck.send(frame);
        assert.throws(() => stuck.send(new Uint8Array(1)), /full/);
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 5);
        channel.send(new Uint8Array(3));
        assert.strictEqual((yield* fake.next(T_DATA_BIN)).chan, 4);

        // Credit for bytes never sent is a broken gateway: Node stops.
        fake.credit(4, 100 * 1024);
        const end = yield* Deferred.await(ended);
        assert.deepStrictEqual(end._tag === "Fault" ? end.error.reason : end._tag, "credit");
        assert.strictEqual(channel.readyState, "closed");
      }),
    ),
  );

  it.effect("sends Node's revocations and that it is saving VMs", () =>
    withLink(({ fake, sessions, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute);
        // Node sends HELLO once the link runs and carries revocations.
        yield* fake.next(T_HELLO);
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        yield* sessions.replace([identity("phone", SCOPES, now), identity("laptop", SCOPES, now)]);
        // Neither is done until the gateway says it is saved; one that isn't fails, in order.
        const phone = yield* Effect.forkChild(sessions.revoke(AuthSessionId.make("phone")));
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE)), { sessionId: "phone" });
        const others = yield* Effect.forkChild(
          Effect.flip(sessions.revokeOthers(AuthSessionId.make("laptop"))),
        );
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE_OTHERS)), {
          keepSessionId: "laptop",
        });
        assert.isUndefined(phone.pollUnsafe());
        fake.narrowed(true);
        assert.isTrue(yield* Fiber.join(phone));
        assert.isUndefined(others.pollUnsafe());
        fake.narrowed(false);
        assert.strictEqual((yield* Fiber.join(others))._tag, "GatewayRevocationUnsavedError");
        for (const tell of yield* ShutdownSaveListeners) tell();
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_INFO)), { saving: true });
      }),
    ),
  );

  it.effect("counts a revoke as done once sent to a gateway that never answers one", () =>
    withLink(({ fake, sessions, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute);
        const now = yield* Clock.currentTimeMillis;
        const laptop = AuthSessionId.make("laptop");
        // Asked before the gateway said which protocol it speaks.
        const early = yield* Effect.forkChild(sessions.revokeOthers(laptop));
        yield* fake.next(T_REVOKE_OTHERS);
        assert.isUndefined(early.pollUnsafe());
        fake.hello({ proto: 1 });
        yield* Fiber.join(early);

        yield* sessions.upsert(identity("phone", SCOPES, now));
        assert.isTrue(yield* sessions.revoke(AuthSessionId.make("phone")));
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE)), { sessionId: "phone" });
      }),
    ),
  );

  it.effect("ends an http channel's streams when Node or the gateway revokes its session", () =>
    withLink(({ fake, sessions, run }) =>
      Effect.gen(function* () {
        // Stands in for an upgraded stream (/ws/voice, a preview): it never ends on its own.
        yield* run(unusedRoute, () => Effect.never);
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        fake.open(1, { peer: 1, kind: "http", identity: identity("phone", SCOPES, now) });
        fake.open(2, { peer: 2, kind: "http", identity: identity("laptop", SCOPES, now) });
        // Opened before revoking, so the revoke ends a live stream.
        yield* Effect.yieldNow;

        fake.revoked("phone");
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 1);
        yield* Effect.forkChild(sessions.revoke(AuthSessionId.make("laptop")));
        assert.strictEqual((yield* fake.next(T_CLOSE)).chan, 2);
      }),
    ),
  );

  it.effect(
    "sends REVOKE_OTHERS before any SESSIONS, and fails a revoke the link can't carry",
    () =>
      withLink(({ fake, ended, sessions, run }) =>
        Effect.gen(function* () {
          yield* run(unusedRoute);
          yield* fake.next(T_HELLO);
          fake.hello();
          const others = yield* Effect.forkChild(
            sessions.revokeOthers(AuthSessionId.make("laptop")),
          );
          assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE_OTHERS)), {
            keepSessionId: "laptop",
          });
          fake.narrowed(true);
          assert.strictEqual(yield* Fiber.join(others), 0);

          yield* sessions.upsert(identity("phone", SCOPES, yield* Clock.currentTimeMillis));
          fake.end();
          yield* Deferred.await(ended);
          const error = yield* Effect.flip(sessions.revoke(AuthSessionId.make("phone")));
          assert.strictEqual(error._tag, "GatewayLinkClosedError");
          // Still ended here: Node never serves a session it was asked to revoke.
          assert.isTrue(Option.isNone(yield* sessions.currentGrant(AuthSessionId.make("phone"))));
        }),
      ),
  );

  it.effect("stops when a gateway that speaks another protocol opens a channel anyway", () =>
    withLink(({ fake, ended, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute);
        fake.hello({ proto: LINK_PROTOCOL.max + 1 });
        fake.open(1, {
          peer: 1,
          kind: "rpc",
          identity: identity("phone", SCOPES, yield* Clock.currentTimeMillis),
        });
        const end = yield* Deferred.await(ended);
        assert.strictEqual(end._tag === "Fault" ? end.error.reason : end._tag, "incompatible");
      }),
    ),
  );

  it.effect("a packaged server stops on a development gateway's HELLO", () =>
    withLink(
      ({ fake, ended, run }) =>
        Effect.gen(function* () {
          yield* run(unusedRoute);
          fake.hello({ dev: true });
          const end = yield* Deferred.await(ended);
          assert.strictEqual(end._tag === "Fault" ? end.error.reason : end._tag, "dev_gateway");
        }),
      { packaged: true },
    ),
  );

  it.effect("hands its release only to a gateway that installs one, even across a mismatch", () =>
    Effect.gen(function* () {
      const answered = yield* Deferred.make<string>();
      const updateGateway: GatewayLink.GatewayLinkOptions["updateGateway"] = (stage) =>
        stage("1.2.3").pipe(
          Effect.flatMap(({ result }) => Deferred.succeed(answered, result)),
          Effect.asVoid,
        );
      yield* withLink(
        ({ fake, run }) =>
          Effect.gen(function* () {
            // An answer nobody waits for, as after a timeout, is no fault.
            fake.hello({ proto: LINK_PROTOCOL.max + 1, takesUpdates: true });
            fake.stageResult({ version: "1.2.2", result: "current" });
            yield* run(unusedRoute);
            const update = yield* fake.next(T_STAGE_UPDATE);
            assert.deepStrictEqual(jsonOf(update), { version: "1.2.3" });
            fake.stageResult({ version: "1.2.3", result: "current" });
            assert.strictEqual(yield* Deferred.await(answered), "current");
          }),
        { updateGateway },
      );
      yield* withLink(
        ({ fake, run, ended }) =>
          Effect.gen(function* () {
            yield* run(unusedRoute);
            fake.hello();
            fake.end();
            yield* Deferred.await(ended);
          }),
        { updateGateway: () => Effect.die("an older gateway got STAGE_UPDATE") },
      );
    }),
  );

  it.effect("stops when the gateway closes the link", () =>
    withLink(({ fake, ended, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute);
        fake.hello();
        fake.end();
        assert.strictEqual((yield* Deferred.await(ended))._tag, "Closed");
      }),
    ),
  );

  it.effect("packaged Linux servers refuse to serve without a gateway; dev servers serve", () =>
    Effect.gen(function* () {
      const refused = (input: Parameters<typeof GatewayLink.requireGateway>[0]) =>
        Effect.isFailure(GatewayLink.requireGateway(input));
      // F10 releases report "dev" telemetry; only the packaged flag decides.
      assert.strictEqual(ServerConfig.telemetryChannel, "dev");
      assert.isTrue(yield* refused({ packaged: true, platform: "linux", fd: undefined }));
      assert.isFalse(yield* refused({ packaged: true, platform: "linux", fd: 8 }));
      assert.isFalse(yield* refused({ packaged: false, platform: "linux", fd: undefined }));
      assert.isFalse(yield* refused({ packaged: true, platform: "darwin", fd: undefined }));
    }),
  );
});
