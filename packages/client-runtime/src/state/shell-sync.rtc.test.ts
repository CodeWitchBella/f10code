import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { makeEnvironmentShellState } from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: TARGET.wsBaseUrl,
  httpAuthorization: null,
  target: TARGET,
};

const LIVE_SHELL_SNAPSHOT: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 1,
};

function session(client: WsRpcProtocolClient): RpcSession.RpcSession {
  return {
    client,
    initialConfig: Effect.succeed({
      shellResumeCompletionMarker: true,
      environment: { serverVersion: "1.0.0" },
    } as never),
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

describe("environment shell synchronization", () => {
  it.effect("loads the shell only over the socket on a route without HTTP", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const subscribeInputs = yield* Queue.unbounded<unknown>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
          Stream.unwrap(
            Queue.offer(subscribeInputs, input).pipe(Effect.as(Stream.fromQueue(events))),
          ),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(
          Option.some<PreparedConnection>({ ...PREPARED, http: "unavailable" }),
        ),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
          load: () => Effect.die("an RTC route has no HTTP to load the shell from"),
        }),
      );

      const input = yield* Queue.take(subscribeInputs);
      expect(input).toMatchObject({ requestCompletionMarker: true });
      expect(input).not.toHaveProperty("afterSequence");
      yield* Queue.offer(events, { kind: "snapshot", snapshot: LIVE_SHELL_SNAPSHOT });
      const loaded = yield* SubscriptionRef.changes(shellState).pipe(
        Stream.filter((state) => state.generation > 0),
        Stream.runHead,
      );
      expect(Option.isSome(loaded)).toBe(true);
    }),
  );
});

describe("environment shell cold start", () => {
  // A server that names its shell flags in the descriptor, and the matching live config.
  const FAMILY_DESCRIPTOR = {
    serverVersion: "1.0.0",
    capabilities: { shellThreadFamilies: true, shellOlderSettled: true },
  } as ExecutionEnvironmentDescriptor;
  const FAMILY_CONFIG = {
    shellThreadFamilies: true,
    shellOlderSettled: true,
    environment: { serverVersion: "1.0.0" },
  };

  it.effect("preserves the active subscription for a promoted session when prepared updates", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
      const subscriptions = yield* Queue.unbounded<unknown>();
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
          Stream.unwrap(
            Queue.offer(subscriptions, input).pipe(Effect.as(Stream.fromQueue(events))),
          ),
      } as unknown as WsRpcProtocolClient;
      const promotedPrepared: PreparedConnection = {
        ...PREPARED,
        descriptor: FAMILY_DESCRIPTOR,
      };
      const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
        Option.some(promotedPrepared),
      );
      const promotedSession: RpcSession.RpcSession = {
        ...session(client),
        initialConfig: Effect.succeed({
          ...FAMILY_CONFIG,
          environment: {
            ...FAMILY_CONFIG.environment,
            environmentId: TARGET.environmentId,
          },
        } as never),
      };
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(promotedSession)),
        openingSession: yield* SubscriptionRef.make(Option.none<RpcSession.RpcSession>()),
        prepared: preparedRef,
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const cache = Persistence.EnvironmentCacheStore.of({
        loadShell: () => Effect.succeedNone,
        saveShell: () => Effect.void,
        loadThread: () => Effect.succeedNone,
        saveThread: () => Effect.void,
        removeThread: () => Effect.void,
        loadServerConfig: () => Effect.succeedNone,
        saveServerConfig: () => Effect.void,
        loadVcsRefs: () => Effect.succeedNone,
        saveVcsRefs: () => Effect.void,
        removeVcsRefs: () => Effect.void,
        clearVcsRefs: () => Effect.void,
        clear: () => Effect.void,
      });
      const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
        load: () => Effect.succeedNone,
      });
      const shellState = yield* makeEnvironmentShellState().pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(Persistence.EnvironmentCacheStore, cache),
        Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
      );

      yield* Queue.take(subscriptions);
      // Simulate a prepared connection refresh (e.g. different descriptor object reference)
      // while the live session's subscription is awaiting its snapshot and completion marker.
      yield* SubscriptionRef.set(
        preparedRef,
        Option.some({
          ...promotedPrepared,
          descriptor: { ...FAMILY_DESCRIPTOR },
        }),
      );
      yield* TestClock.adjust("1 millis");
      yield* Queue.offerAll(events, [
        { kind: "snapshot", snapshot: { ...v2ShellSnapshot, snapshotSequence: 33 } },
        { kind: "synchronized" },
      ]);
      const live = Option.getOrThrow(
        yield* SubscriptionRef.changes(shellState).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        ),
      );
      expect(Option.getOrThrow(live.snapshot).snapshotSequence).toBe(33);
    }),
  );
});
