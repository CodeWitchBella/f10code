import type { AuthAccessSnapshot, AuthAccessStreamSnapshotEvent } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import type { RtcGatewayStatus } from "@t3tools/contracts/rtcAuth";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  type PreparedConnection,
  RtcConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { type RtcAuthClient, RtcAuthUnavailable } from "../rtc/authClient.ts";
import { createdPairingLinkEnded } from "../environmentAccess.ts";
import {
  applyAuthAccessStreamEvent,
  EMPTY_AUTH_ACCESS_SNAPSHOT,
  rereadAuthAccess,
  followGatewayOr,
  revokeGuest,
} from "./auth.ts";

describe("applyAuthAccessStreamEvent", () => {
  it("accumulates rapid pairing-link and client updates into one snapshot", () => {
    const pairingLink = {
      id: "pairing-link",
      scopes: ["orchestration:read"],
      subject: "subject",
      label: "Phone",
      createdAt: DateTime.makeUnsafe("2036-04-07T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2036-04-07T00:05:00.000Z"),
    } as const;
    const clientSession = {
      sessionId: AuthSessionId.make("session-client"),
      subject: "subject",
      scopes: ["orchestration:read"],
      method: "browser-session-cookie",
      client: {
        label: "Phone",
        deviceType: "mobile",
      },
      issuedAt: DateTime.makeUnsafe("2036-04-07T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2036-05-07T00:00:00.000Z"),
      lastConnectedAt: null,
      connected: true,
      current: false,
    } as const;

    const withPairingLink = applyAuthAccessStreamEvent(EMPTY_AUTH_ACCESS_SNAPSHOT, {
      version: 1,
      revision: 1,
      type: "pairingLinkUpserted",
      payload: pairingLink,
    });
    const withClient = applyAuthAccessStreamEvent(withPairingLink, {
      version: 1,
      revision: 2,
      type: "clientUpserted",
      payload: clientSession,
    });

    expect(withClient).toEqual({
      pairingLinks: [pairingLink],
      clientSessions: [clientSession],
    });
  });
});

describe("rereadAuthAccess", () => {
  it.effect("ends a link that was gone before any snapshot listed it, and not before", () =>
    Effect.gen(function* () {
      const answers = yield* Queue.unbounded<AuthAccessStreamSnapshotEvent>();
      const empty = (): AuthAccessStreamSnapshotEvent => ({
        version: 1,
        revision: 1,
        type: "snapshot",
        payload: { ...EMPTY_AUTH_ACCESS_SNAPSHOT },
      });
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const atom = Atom.make(Stream.fromEffectRepeat(Queue.take(answers)));
      const seen = yield* Queue.unbounded<AuthAccessSnapshot>();
      registry.subscribe(atom, (result) => {
        if (result._tag === "Success") Queue.offerUnsafe(seen, result.value.payload);
      });
      yield* Queue.offer(answers, empty());
      yield* Queue.take(seen);

      const staleSnapshot = rereadAuthAccess(registry, atom);
      const created = { id: "link", expiresAt: "2999-01-01T00:00:00.000Z", staleSnapshot };
      expect(staleSnapshot).not.toBeNull();
      expect(createdPairingLinkEnded(created, staleSnapshot, 0)).toBe(false);

      // The answer looks the same as the snapshot from before the link.
      yield* Queue.offer(answers, empty());
      let latest = yield* Queue.take(seen);
      if (latest === staleSnapshot) latest = yield* Queue.take(seen);
      expect(createdPairingLinkEnded(created, latest, 0)).toBe(true);
    }),
  );
});

const makeSupervisor = Effect.fnUntraced(function* (
  auth: RtcAuthClient,
  session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>,
) {
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: new RtcConnectionTarget({
      environmentId: EnvironmentId.make("environment-rtc"),
      label: "Desk",
      connectionId: "rtc:environment-rtc",
    }),
    state: yield* SubscriptionRef.make({} as SupervisorConnectionState),
    session,
    prepared: yield* SubscriptionRef.make(
      Option.some({ rtcHttp: { auth } } as unknown as PreparedConnection),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    checkHttpOrigin: Effect.void,
  });
});

describe("followGatewayOr", () => {
  it.effect("subscribes again on the next session after the channel closes", () =>
    Effect.gen(function* () {
      const status = (liveChannels: number) => ({ liveChannels }) as unknown as RtcGatewayStatus;
      let subscriptions = 0;
      const firstClosed = yield* Deferred.make<void>();
      const auth: RtcAuthClient = {
        request: () => Effect.die("unused"),
        subscribe: () => {
          subscriptions += 1;
          const initial = Stream.succeed({
            _tag: "Initial" as const,
            value: status(subscriptions),
          });
          // The first session's channel closes right after its snapshot.
          return subscriptions === 1
            ? Stream.concat(
                initial,
                Stream.fromEffect(
                  Deferred.succeed(firstClosed, undefined).pipe(
                    Effect.andThen(Effect.fail(new RtcAuthUnavailable({ reason: "closed" }))),
                  ),
                ),
              )
            : Stream.concat(initial, Stream.never);
        },
      } as RtcAuthClient;
      const session = yield* SubscriptionRef.make(Option.some({} as RpcSession.RpcSession));
      const supervisor = yield* makeSupervisor(auth, session);
      const updates = yield* followGatewayOr(
        (client) => client.subscribe("status.subscribe").pipe(Stream.map((update) => update.value)),
        Stream.never,
      ).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild,
      );
      yield* Deferred.await(firstClosed);
      yield* Effect.yieldNow;
      expect(updates.pollUnsafe()).toBeUndefined();

      yield* SubscriptionRef.set(session, Option.none());
      yield* SubscriptionRef.set(session, Option.some({} as RpcSession.RpcSession));
      expect(yield* Fiber.join(updates)).toEqual([status(1), status(2)]);
    }),
  );
});

describe("revokeGuest", () => {
  it.effect("tells the guest first, and removes them also when the server doesn't answer", () =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const auth = {
        request: (op: string) => Effect.sync(() => void calls.push(op)),
      } as unknown as RtcAuthClient;
      const client = {
        [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: { type: string }) => {
          calls.push(command.type);
          return Effect.never;
        },
      };
      const supervisor = yield* makeSupervisor(
        auth,
        yield* SubscriptionRef.make(
          Option.some({ client, initialConfig: Effect.never } as unknown as RpcSession.RpcSession),
        ),
      );
      const removal = yield* revokeGuest({
        shareId: RtcGuestShareId.make("a".repeat(22)),
        threadId: ThreadId.make("thread-1"),
      }).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(removal);
      expect(calls).toEqual(["thread.guest-share.close", "guest.revoke"]);
    }),
  );
});
