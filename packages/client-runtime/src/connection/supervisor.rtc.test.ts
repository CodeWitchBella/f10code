import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RtcConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const REMOTE_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "remote-route",
});
const REMOTE_PROFILE = Option.some(
  new BearerConnectionProfile({
    connectionId: REMOTE_TARGET.connectionId,
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    httpBaseUrl: "https://desk.example.com/",
    wsBaseUrl: "wss://desk.example.com/",
  }),
);
const isRemoteRoute = (target: ConnectionTarget) =>
  target._tag === "BearerConnectionTarget" && target.connectionId === REMOTE_TARGET.connectionId;

const routeLabel = (target: ConnectionTarget) => (isRemoteRoute(target) ? "remote" : target._tag);

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const REMOTE_ENTRY: ConnectionCatalogEntry = {
  target: REMOTE_TARGET,
  profile: REMOTE_PROFILE,
  enabled: true,
};

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as WsRpcProtocolClient;

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
} satisfies ConnectionRoute;
const LAN_THEN_REMOTE_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  alternateRoutes: [{ target: REMOTE_TARGET, profile: REMOTE_PROFILE }],
  enabled: true,
};

const LAN_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  enabled: true,
};

const RTC_ENTRY: ConnectionCatalogEntry = {
  target: new RtcConnectionTarget({
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    connectionId: "rtc:environment-1",
  }),
  profile: Option.none(),
  enabled: true,
};

/** A mobile app's foreground, which RTC dials wait for. */
function makeDialGate(foreground: boolean) {
  const listeners = new Set<(foreground: boolean) => void>();
  return {
    gate: {
      isForeground: () => foreground,
      onChange: (listener: (foreground: boolean) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    setForeground: (next: boolean) =>
      Effect.sync(() => {
        foreground = next;
        for (const listener of Array.from(listeners)) listener(next);
      }),
  };
}

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
}) {
  const prepareCount = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });

  const connectivity = Connectivity.Connectivity.of({
    status: Effect.succeed("online"),
    changes: Stream.never,
  });

  const prepare = Effect.fn("TestConnectionDriver.prepare")(function* (target: ConnectionTarget) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return PREPARED_CONNECTION;
  });

  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");

  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const prepared = yield* prepare(target);
    yield* reportProgress({ stage: "opening", prepared });

    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);

    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: TEST_RPC_CLIENT,
        initialConfig: Effect.die(new Error("Initial config is not used by supervisor tests.")),
        subscribeServerConfig: () => Stream.never,
        ready: Effect.void,
        probe: options?.probe?.(attempt) ?? Effect.void,
        inboundFrames: Effect.succeed(0),
        awaitingReply: Effect.succeed(false),
        closed: Effect.never,
      } satisfies RpcSession.RpcSession),
      () => Ref.update(releaseCount, (count) => count + 1),
    );

    yield* reportProgress({ stage: "synchronizing", prepared });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.RouteConnection;
  });

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    return yield* ConnectionDriver.connectOverRoutes(entry, checkRoute, (route) =>
      connectRoute(route.target, reportProgress),
    );
  });

  const layerDependencies = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect,
        preflight: (_entry, route) =>
          checkRoute(route).pipe(
            Effect.map((check): ConnectionDriver.RoutePreflight =>
              check === "answered" ? "ready" : check,
            ),
          ),
        checkHost: () => Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    sessionCount,
    releaseCount,
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
  };
});

describe("EnvironmentSupervisor", () => {
  it.effect("redials a revoked RTC device only when the user asks", () =>
    Effect.gen(function* () {
      const revoked = new ConnectionBlockedError({
        reason: "authentication",
        detail: "This device was removed.",
        hop: "server",
        failureCause: "rtc_revoked",
      });
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(revoked) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      yield* harness.wake("credentials-changed");
      yield* harness.wake("application-active");
      yield* Effect.yieldNow;
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("backs an RTC route off further on each failure, and a minute after a rate limit", () =>
    Effect.gen(function* () {
      const peerFailed = new ConnectionTransientError({
        reason: "transport",
        detail: "Could not open the encrypted connection.",
        hop: "server",
        failureCause: "rtc_peer_failed",
      });
      const rateLimited = new ConnectionTransientError({
        reason: "network",
        detail: "ntfy rate limit hit, wait a minute.",
        hop: "signaling",
        failureCause: "rtc_signaling_rate_limited",
        httpStatus: 429,
      });
      const failures = [peerFailed, peerFailed, rateLimited, rateLimited, peerFailed];
      const harness = yield* makeHarness({
        prepare: (attempt) => Effect.fail(failures[attempt - 1] ?? peerFailed),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        {
          target: new RtcConnectionTarget({
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            connectionId: "rtc:environment-1",
          }),
          profile: Option.none(),
          enabled: true,
        },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));
      const backoffs: Array<SupervisorConnectionState> = [];
      const delays: Array<number> = [];
      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "backoff"),
        Stream.runForEach((state) =>
          Effect.gen(function* () {
            backoffs.push(state);
            delays.push(state.retryAt! - (yield* Clock.currentTimeMillis));
          }),
        ),
        Effect.forkChild,
      );

      for (const [attempt, wait] of [
        [1, "5 seconds"],
        [2, "10 seconds"],
      ] as const) {
        yield* awaitState(
          supervisor.state,
          (state) => state.attempt === attempt && state.phase === "backoff",
        );
        yield* TestClock.adjust(wait);
      }
      yield* awaitState(
        supervisor.state,
        (state) => state.attempt === 3 && state.phase === "backoff",
      );
      // A rate limit holds through returning to the app; only Retry skips it.
      yield* harness.wake("application-active");
      yield* TestClock.adjust("59 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
      yield* TestClock.adjust("1 second");
      yield* awaitState(
        supervisor.state,
        (state) => state.attempt === 4 && state.phase === "backoff",
      );
      yield* TestClock.adjust("1 minute");
      yield* awaitState(
        supervisor.state,
        (state) => state.attempt === 5 && state.phase === "backoff",
      );

      expect(delays).toEqual([5_000, 10_000, 60_000, 60_000, 80_000]);
      // The rate limit keeps the reason the retries started with.
      expect(backoffs[2]?.lastFailure?.message).toBe(
        "ntfy rate limit hit, wait a minute. Before that: Could not open the encrypted connection.",
      );
      expect(backoffs[3]?.lastFailure).toBe(backoffs[2]?.lastFailure);

      yield* supervisor.retryNow;
      yield* awaitState(
        supervisor.state,
        (state) => state.attempt === 1 && state.phase === "backoff",
      );
      expect(delays.at(-1)).toBe(5_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("EnvironmentSupervisor routes", () => {
  it.effect("connects over a later route before a slow LAN reachability check times out", () =>
    Effect.gen(function* () {
      const checkingLan = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          routeLabel(route.target) === "BearerConnectionTarget"
            ? Deferred.succeed(checkingLan, undefined).pipe(
                Effect.andThen(Effect.sleep("2500 millis")),
                Effect.as("silent" as const),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_REMOTE_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(checkingLan);
      yield* TestClock.adjust("500 millis");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(
        routeLabel(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target),
      ).toBe("remote");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("skips a silent LAN route and connects over a later route", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(
            routeLabel(route.target) === "BearerConnectionTarget" ? "silent" : "unchecked",
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_REMOTE_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(routeLabel(prepared.target)).toBe("remote");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("re-dials an RTC route at once when the network changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RTC_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.wake("network-changed");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);

      // A flapping network re-dials once per window; the next change only probes.
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("31 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      yield* harness.wake("network-changed");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3,
      );
    }),
  );

  it.effect("restarts an RTC attempt when the network changes, once per window", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({
        prepare: (attempt) => Queue.offer(started, attempt).pipe(Effect.andThen(Effect.never)),
      });
      yield* EnvironmentSupervisor.make(RTC_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(harness.dependencies),
      );
      expect(yield* Queue.take(started)).toBe(1);

      yield* harness.wake("network-changed");
      expect(yield* Queue.take(started)).toBe(2);
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("10 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      yield* TestClock.adjust("25 seconds");
      yield* harness.wake("network-changed");
      expect(yield* Queue.take(started)).toBe(3);
    }),
  );

  it.effect("holds the setup clock while an RTC dial waits for the foreground", () =>
    Effect.gen(function* () {
      const app = makeDialGate(false);
      const started = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({
        prepare: (attempt) => Queue.offer(started, attempt).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RTC_ENTRY, {
        initiallyDesired: true,
        rtcDialGate: app.gate,
      }).pipe(Effect.provide(harness.dependencies));
      expect(yield* Queue.take(started)).toBe(1);

      yield* TestClock.adjust("5 minutes");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connecting");

      // A long resume leaves the held dial to start by itself: one offer, not two.
      yield* app.setForeground(true);
      yield* harness.wake("application-active-long");
      yield* TestClock.adjust("70 seconds");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connecting",
        attempt: 1,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* TestClock.adjust("6 seconds");
      expect(
        yield* awaitState(supervisor.state, (state) => state.phase === "backoff"),
      ).toMatchObject({ lastFailure: { reason: "timeout" } });
    }),
  );

  it.effect("restarts an ungated RTC attempt on a long resume", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<number>();
      const harness = yield* makeHarness({
        prepare: (attempt) => Queue.offer(started, attempt).pipe(Effect.andThen(Effect.never)),
      });
      yield* EnvironmentSupervisor.make(RTC_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(harness.dependencies),
      );
      expect(yield* Queue.take(started)).toBe(1);
      yield* harness.wake("application-active-long");
      expect(yield* Queue.take(started)).toBe(2);
    }),
  );

  it.effect.each([
    ["LAN", LAN_ENTRY],
    ["remote", REMOTE_ENTRY],
  ] as const)("keeps a %s socket that answers the probe after a network change", ([, entry]) =>
    Effect.gen(function* () {
      const probes = yield* Ref.make(0);
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: () => Ref.update(probes, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("20 seconds");
      expect(yield* Ref.get(probes)).toBe(1);
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }),
  );

  it.effect("re-dials an RTC route when the network changes during a resume probe", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RTC_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.wake("application-active");
      yield* harness.wake("network-changed");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );
});
