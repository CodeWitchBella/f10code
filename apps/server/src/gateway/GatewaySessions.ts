// Sessions the gateway authenticated, in memory only: the gateway owns devices and grants, Node
// keeps their scopes for per-RPC checks and can only take access away. No SQLite rows, so nothing
// that lists or revokes stored sessions can mistake one for a credential Node issued.
import type { AuthEnvironmentScope, AuthSessionId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import type { Identity } from "./linkFrames.ts";

/** Gateway sessions are bound to a device key, like the RTC sessions they replace. */
const GATEWAY_SESSION_METHOD = "dpop-access-token" as const;

/** What Node asks the gateway to take away; the link sends it as REVOKE / REVOKE_OTHERS. */
export type Narrowing =
  | { readonly type: "revoke"; readonly sessionId: AuthSessionId }
  | { readonly type: "revokeOthers"; readonly keepSessionId: AuthSessionId };

export const authenticatedSession = (identity: Identity): AuthenticatedSession => ({
  sessionId: identity.sessionId,
  subject: identity.subject,
  method: GATEWAY_SESSION_METHOD,
  scopes: identity.scopes,
  proofKeyThumbprint: identity.kid,
  expiresAt: DateTime.makeUnsafe(identity.expiresAt),
});

interface Entry {
  readonly identity: Identity;
  /** Revoked by the gateway, by Node, or missing from a SESSIONS snapshot. Never live again. */
  readonly ended: boolean;
}

export class GatewaySessions extends Context.Service<
  GatewaySessions,
  {
    /** Whether the gateway issued this session (live or ended) since this process started. */
    readonly owns: (sessionId: AuthSessionId) => boolean;
    /** The grant as the gateway last described it; none once ended or expired. */
    readonly currentGrant: (sessionId: AuthSessionId) => Effect.Effect<
      Option.Option<{
        readonly method: typeof GATEWAY_SESSION_METHOD;
        readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
        readonly expiresAt: DateTime.DateTime;
      }>
    >;
    /** Completes when the session ends or expires; an extension (SESSION) moves the expiry. */
    readonly awaitInvalidation: (sessionId: AuthSessionId) => Effect.Effect<void>;
    /** SESSIONS: the gateway's live sessions; any other one this process knew has ended. */
    readonly replace: (identities: ReadonlyArray<Identity>) => Effect.Effect<void>;
    /** OPEN or SESSION. An ended session stays ended. */
    readonly upsert: (identity: Identity) => Effect.Effect<void>;
    /** REVOKED. */
    readonly end: (sessionId: AuthSessionId) => Effect.Effect<void>;
    /** Ends a live gateway session here at once and asks the gateway to revoke it. */
    readonly revoke: (sessionId: AuthSessionId) => Effect.Effect<boolean>;
    /** Ends every live gateway session but `keep` and asks the gateway to do the same. */
    readonly revokeOthers: (keep: AuthSessionId) => Effect.Effect<number>;
    readonly narrowings: Queue.Dequeue<Narrowing>;
  }
>()("t3/gateway/GatewaySessions") {}

const make = Effect.gen(function* () {
  const sessions = new Map<AuthSessionId, Entry>();
  const changed = yield* PubSub.unbounded<AuthSessionId>();
  const narrowings = yield* Queue.unbounded<Narrowing>();
  // Set by the first SESSIONS: only then is there a gateway to ask.
  let linked = false;

  const live = (entry: Entry | undefined, now: number) =>
    entry !== undefined && !entry.ended && entry.identity.expiresAt > now;

  const endEntry = (sessionId: AuthSessionId) => {
    const entry = sessions.get(sessionId);
    if (entry === undefined || entry.ended) return false;
    sessions.set(sessionId, { ...entry, ended: true });
    return true;
  };

  const publish = (ids: ReadonlyArray<AuthSessionId>) =>
    Effect.forEach(ids, (id) => PubSub.publish(changed, id), { discard: true });

  const currentGrant: GatewaySessions["Service"]["currentGrant"] = Effect.fn(
    "GatewaySessions.currentGrant",
  )(function* (sessionId) {
    const entry = sessions.get(sessionId);
    if (!live(entry, yield* Clock.currentTimeMillis)) return Option.none();
    return Option.some({
      method: GATEWAY_SESSION_METHOD,
      scopes: entry!.identity.scopes,
      expiresAt: DateTime.makeUnsafe(entry!.identity.expiresAt),
    });
  });

  const awaitInvalidation: GatewaySessions["Service"]["awaitInvalidation"] = Effect.fn(
    "GatewaySessions.awaitInvalidation",
  )(function* (sessionId) {
    // Subscribed before the first read, so a change in between still wakes the loop.
    const subscription = yield* PubSub.subscribe(changed);
    const nextChange = Effect.gen(function* () {
      while ((yield* PubSub.take(subscription)) !== sessionId) {
        // Another session changed.
      }
    });
    while (true) {
      const entry = sessions.get(sessionId);
      const now = yield* Clock.currentTimeMillis;
      if (!live(entry, now)) return;
      yield* Effect.raceFirst(
        nextChange,
        Effect.sleep(Duration.millis(entry!.identity.expiresAt - now)),
      );
    }
  }, Effect.scoped);

  const replace: GatewaySessions["Service"]["replace"] = (identities) =>
    Effect.suspend(() => {
      linked = true;
      const listed = new Set(identities.map((identity) => identity.sessionId));
      const touched: Array<AuthSessionId> = [];
      for (const id of sessions.keys()) if (!listed.has(id) && endEntry(id)) touched.push(id);
      for (const identity of identities) {
        if (sessions.get(identity.sessionId)?.ended === true) continue;
        sessions.set(identity.sessionId, { identity, ended: false });
        touched.push(identity.sessionId);
      }
      return publish(touched);
    });

  const upsert: GatewaySessions["Service"]["upsert"] = (identity) =>
    Effect.suspend(() => {
      if (sessions.get(identity.sessionId)?.ended === true) return Effect.void;
      sessions.set(identity.sessionId, { identity, ended: false });
      return PubSub.publish(changed, identity.sessionId);
    });

  const end: GatewaySessions["Service"]["end"] = (sessionId) =>
    Effect.suspend(() => (endEntry(sessionId) ? PubSub.publish(changed, sessionId) : Effect.void));

  const revoke: GatewaySessions["Service"]["revoke"] = Effect.fn("GatewaySessions.revoke")(
    function* (sessionId) {
      if (!endEntry(sessionId)) return false;
      yield* Queue.offer(narrowings, { type: "revoke", sessionId });
      yield* PubSub.publish(changed, sessionId);
      return true;
    },
  );

  const revokeOthers: GatewaySessions["Service"]["revokeOthers"] = Effect.fn(
    "GatewaySessions.revokeOthers",
  )(function* (keep) {
    if (!linked) return 0;
    const ended = [...sessions.keys()].filter((id) => id !== keep && endEntry(id));
    // Sent even when nothing here was live: the gateway may know sessions Node hasn't seen.
    yield* Queue.offer(narrowings, { type: "revokeOthers", keepSessionId: keep });
    yield* publish(ended);
    return ended.length;
  });

  return GatewaySessions.of({
    owns: (sessionId) => sessions.has(sessionId),
    currentGrant,
    awaitInvalidation,
    replace,
    upsert,
    end,
    revoke,
    revokeOthers,
    narrowings,
  });
});

export const layer = Layer.effect(GatewaySessions, make);
