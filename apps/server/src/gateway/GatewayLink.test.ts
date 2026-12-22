import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import type { DataChannelLike } from "@t3tools/shared/rtc/dataChannelSocket";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { HttpServerResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { RtcHttpChannel } from "../rtc/RtcHttpChannel.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ShutdownSaveListeners } from "../shutdownSave.ts";
import { WsRpcRoute } from "../wsRpcRoute.ts";
import * as GatewayLink from "./GatewayLink.ts";
import * as GatewaySessions from "./GatewaySessions.ts";
import { type FakeGateway, identity, jsonOf, makeFakeGateway } from "./GatewayLink.testkit.ts";
import { T_CLOSE, T_DATA_BIN, T_HELLO, T_INFO, T_REVOKE, T_REVOKE_OTHERS } from "./linkFrames.ts";

const SCOPES = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

const layerEnvironment = Layer.mergeAll(
  ServerEnvironment.layerIdentity,
  ServerSettings.layerTest({ environmentName: " Test box " }),
).pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-gateway-link-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** Channels refused before serving must never reach a route. */
const unusedRoute = WsRpcRoute.of({ serve: () => Effect.die("route reached") });

interface Linked {
  readonly fake: FakeGateway;
  readonly ended: Deferred.Deferred<GatewayLink.LinkEnd>;
  readonly sessions: GatewaySessions.GatewaySessions["Service"];
  /** Starts serving; `http` stands in for the router on "http" channels. */
  readonly run: (
    route: WsRpcRoute["Service"],
    http?: (channel: DataChannelLike) => Effect.Effect<void, never, Scope.Scope>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

const withLink = <A, E>(
  body: (linked: Linked) => Effect.Effect<A, E, Scope.Scope>,
  options: { readonly packaged?: boolean } = {},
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
        run: (route, http) =>
          Effect.asVoid(
            Effect.forkScoped(
              link.run(route).pipe(
                Effect.provideService(RtcHttpChannel, {
                  serve: (channel) =>
                    http === undefined ? Effect.sync(() => channel.close()) : http(channel),
                }),
              ),
            ),
          ),
      });
    }).pipe(
      Effect.provide(
        GatewayLink.layerSocket(fake.node, {
          packaged: options.packaged ?? false,
          onEnd: (end) => Deferred.succeed(ended, end).pipe(Effect.asVoid),
        }).pipe(Layer.provideMerge(GatewaySessions.layer), Layer.provide(layerEnvironment)),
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
        yield* run(
          WsRpcRoute.of({
            serve: (request, authenticate) =>
              Effect.gen(function* () {
                const session = yield* Effect.orDie(authenticate);
                const { search } = new URL(request.url, "http://rtc.invalid");
                yield* Deferred.succeed(served, { search, session });
                yield* sessions.awaitInvalidation(session.sessionId);
                return HttpServerResponse.empty();
              }),
          }),
        );
        const hello = jsonOf(yield* fake.next(T_HELLO)) as Record<string, unknown>;
        assert.deepStrictEqual(
          { ...hello, environmentId: typeof hello.environmentId },
          {
            proto: [1, 1],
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

  it.effect("closes channels with no identity or no scopes, and webhook channels for now", () =>
    withLink(({ fake, run }) =>
      Effect.gen(function* () {
        yield* run(unusedRoute, () => Effect.die("http reached"));
        const now = yield* Clock.currentTimeMillis;
        fake.hello();
        fake.open(1, { peer: 1, kind: "rpc", identity: identity("empty", [], now) });
        fake.open(2, { peer: 1, kind: "http" });
        fake.open(3, { peer: 2, kind: "hook" });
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

  it.effect("counts a channel's buffered bytes until the gateway credits them", () =>
    withLink(({ fake, ended, run }) =>
      Effect.gen(function* () {
        const opened = yield* Deferred.make<DataChannelLike>();
        yield* run(unusedRoute, (channel) =>
          Deferred.succeed(opened, channel).pipe(Effect.andThen(Effect.never)),
        );
        fake.hello();
        fake.open(4, {
          peer: 1,
          kind: "http",
          identity: identity("laptop", SCOPES, yield* Clock.currentTimeMillis),
        });
        const channel = yield* Deferred.await(opened);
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
        assert.isTrue(yield* sessions.revoke(AuthSessionId.make("phone")));
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE)), { sessionId: "phone" });
        assert.strictEqual(yield* sessions.revokeOthers(AuthSessionId.make("laptop")), 0);
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE_OTHERS)), {
          keepSessionId: "laptop",
        });
        for (const tell of yield* ShutdownSaveListeners) tell();
        assert.deepStrictEqual(jsonOf(yield* fake.next(T_INFO)), { saving: true });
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
        assert.isTrue(yield* sessions.revoke(AuthSessionId.make("laptop")));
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
          assert.strictEqual(yield* sessions.revokeOthers(AuthSessionId.make("laptop")), 0);
          assert.deepStrictEqual(jsonOf(yield* fake.next(T_REVOKE_OTHERS)), {
            keepSessionId: "laptop",
          });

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
        fake.hello({ proto: 2 });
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
