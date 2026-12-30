import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { describe, expect, it } from "@effect/vitest";
import { generateRtcKeys } from "@t3tools/shared/rtc/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { makeFakePlatform } from "../../testkit/FakePlatform.ts";
import type { RtcAuthClient } from "../rtc/authClient.ts";
import type { RtcHttpLink } from "../rtc/httpLink.ts";
import * as RtcClientKeyStore from "../rtc/keyStore.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { RtcConnectionProfile, RtcConnectionRegistration, rtcConnectionId } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import { ConnectionBlockedError, RtcConnectionTarget } from "./model.ts";
import * as EnvironmentRegistry from "./registry.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const CONNECTION_ID = rtcConnectionId(ENVIRONMENT_ID);
const TARGET = new RtcConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Desk",
  connectionId: CONNECTION_ID,
});

const PHASES = { online: "connected", offline: "connecting", revoked: "blocked" } as const;

/** A registry with one paired environment, whose gateway answers a revoke with `revoke`. */
const setup = Effect.fn("TestRegistry.setup")(function* (
  host: "online" | "offline" | "revoked",
  revoke: Effect.Effect<unknown> = Effect.succeed({ revoked: true }),
) {
  const keys = yield* generateRtcKeys();
  const platform = yield* makeFakePlatform();
  const revokes: Array<unknown> = [];
  let dials = 0;
  const context = yield* Layer.build(
    EnvironmentRegistry.layer.pipe(
      Layer.provideMerge(RtcClientKeyStore.layerMemory([[CONNECTION_ID, keys]])),
      Layer.provideMerge(
        Layer.sync(ConnectionDriver.ConnectionDriver, () =>
          ConnectionDriver.ConnectionDriver.of({
            preflight: () => Effect.succeed("unchecked"),
            checkHost: () => Effect.succeed("unchecked"),
            connect: () => {
              dials += 1;
              if (host === "offline") return Effect.never;
              if (host === "revoked") {
                return Effect.fail(
                  new ConnectionBlockedError({
                    reason: "authentication",
                    detail: "Removed.",
                    failureCause: "rtc_revoked",
                  }),
                );
              }
              const auth = {
                request: (op: string, args: unknown) =>
                  Effect.suspend(() => {
                    revokes.push([op, args]);
                    return revoke;
                  }),
              } as unknown as RtcAuthClient;
              return Effect.succeed({
                prepared: {
                  environmentId: ENVIRONMENT_ID,
                  label: "Desk",
                  httpBaseUrl: "https://rtc.invalid/",
                  socketUrl: "wss://rtc.invalid/ws",
                  httpAuthorization: null,
                  http: "unavailable" as const,
                  target: TARGET,
                  rtcHttp: { auth, subscribe: () => () => {} } as unknown as RtcHttpLink,
                  rtcClientKid: keys.kid,
                },
                session: {
                  client: {
                    [WS_METHODS.authGetSession]: () =>
                      Effect.succeed({ authenticated: true, sessionId: "own-session" }),
                  } as unknown as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              });
            },
          }),
        ),
      ),
      Layer.provideMerge(platform.makeLayer()),
    ),
  );
  return yield* Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const keyStore = yield* RtcClientKeyStore.RtcClientKeyStore;
    yield* registry.register(
      new RtcConnectionRegistration({
        target: TARGET,
        profile: new RtcConnectionProfile({
          connectionId: CONNECTION_ID,
          environmentId: ENVIRONMENT_ID,
          label: "Desk",
          rtc: {
            nt: "https://ntfy.example.test",
            mailbox: `f10-in-test-${"M".repeat(22)}`,
            keys: keys.publicKeys,
            clientKid: keys.kid,
          },
        }),
      }),
    );
    yield* registry.start;
    yield* registry.stateChanges(ENVIRONMENT_ID).pipe(
      Stream.filter(({ phase }) => phase === PHASES[host]),
      Stream.runHead,
    );
    const expectForgotten = Effect.gen(function* () {
      expect((yield* SubscriptionRef.get(registry.entries)).has(ENVIRONMENT_ID)).toBe(false);
      expect(Option.isNone(yield* keyStore.get(CONNECTION_ID))).toBe(true);
    });
    /** Another tab pairs again: it stores new keys, which this registry isn't told about. */
    const pairElsewhere = Effect.flatMap(generateRtcKeys(), (next) =>
      keyStore.put(CONNECTION_ID, next),
    );
    return { registry, revokes, expectForgotten, pairElsewhere, dials: () => dials };
  }).pipe(Effect.provideContext(context));
});

const OWN_REVOKE = ["device.revoke", { sessionId: "own-session" }];

describe("removing an end-to-end encrypted environment", () => {
  it.effect("ends its own session on the host first, but not when only switched off", () =>
    Effect.gen(function* () {
      const { registry, revokes, expectForgotten } = yield* setup("online");
      yield* registry.setEnabled(ENVIRONMENT_ID, false);
      expect(revokes).toEqual([]);
      yield* registry.setEnabled(ENVIRONMENT_ID, true);
      yield* registry.stateChanges(ENVIRONMENT_ID).pipe(
        Stream.filter(({ phase }) => phase === "connected"),
        Stream.runHead,
      );

      expect(yield* registry.remove(ENVIRONMENT_ID)).toBe("ended");
      expect(revokes).toEqual([OWN_REVOKE]);
      yield* expectForgotten;
    }).pipe(Effect.scoped),
  );

  it.effect("removes at once when the host is offline, and says its session is left", () =>
    Effect.gen(function* () {
      const { registry, revokes, expectForgotten, dials } = yield* setup("offline");
      const before = dials();
      // Would hang on the test clock if it waited for anything.
      expect(yield* registry.remove(ENVIRONMENT_ID)).toBe("left");
      expect(revokes).toEqual([]);
      expect(dials()).toBe(before);
      yield* expectForgotten;
    }).pipe(Effect.scoped),
  );

  it.effect("stops waiting for a host that no longer answers", () =>
    Effect.gen(function* () {
      const { registry, revokes, expectForgotten } = yield* setup("online", Effect.never);
      const started = yield* Clock.currentTimeMillis;
      const removal = yield* Effect.forkChild(registry.removeRoute(ENVIRONMENT_ID, CONNECTION_ID));
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(removal)).toBe("left");
      expect((yield* Clock.currentTimeMillis) - started).toBe(3_000);
      expect(revokes).toEqual([OWN_REVOKE]);
      yield* expectForgotten;
    }).pipe(Effect.scoped),
  );

  it.effect("does not call a session ended that another tab's new pairing left there", () =>
    Effect.gen(function* () {
      for (const host of ["online", "revoked"] as const) {
        const { registry, expectForgotten, pairElsewhere } = yield* setup(host);
        yield* pairElsewhere;
        expect(yield* registry.remove(ENVIRONMENT_ID)).toBe("left");
        yield* expectForgotten;
      }
      const { registry } = yield* setup("revoked");
      expect(yield* registry.remove(ENVIRONMENT_ID)).toBe("ended");
    }).pipe(Effect.scoped),
  );

  it.effect("does not call a session ended that the gateway did not revoke", () =>
    Effect.gen(function* () {
      const { registry, revokes } = yield* setup("online", Effect.succeed({ revoked: false }));
      expect(yield* registry.remove(ENVIRONMENT_ID)).toBe("left");
      expect(revokes).toEqual([OWN_REVOKE]);
    }).pipe(Effect.scoped),
  );
});
