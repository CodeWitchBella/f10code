// Sessions the gateway authenticated, in memory only: the gateway owns devices and grants, Node
// keeps their scopes for per-RPC checks and can only take access away. No SQLite rows, so nothing
// that lists or revokes stored sessions can mistake one for a credential Node issued.
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { AuthSessionId } from "@t3tools/contracts/baseSchemas";
import type { RtcGuestShareId } from "@t3tools/contracts/rtc";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import type { AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import type { Identity } from "./linkFrames.ts";

/** Gateway sessions are bound to a device key, like the RTC sessions they replace. */
const GATEWAY_SESSION_METHOD = "dpop-access-token" as const;

/** What Node asks the gateway to take away; the link sends each as the frame of its name. */
export type Narrowing =
  | { readonly type: "revoke"; readonly sessionId: AuthSessionId }
  | { readonly type: "revokeOthers"; readonly keepSessionId: AuthSessionId }
  | { readonly type: "revokeGuest" | "revokeGuestLink"; readonly shareId: RtcGuestShareId };

/** Node took access away here, but the link was gone before the gateway was told. */
export class GatewayLinkClosedError extends Schema.TaggedError<GatewayLinkClosedError>()(
  "GatewayLinkClosedError",
  {},
) {
  override get message() {
    return "The gateway link is closed; the gateway was not told. Revoke the device again once F10 restarts.";
  }
}

/** The gateway cut the access off, but a restart of F10 may bring it back. */
export class GatewayRevocationUnsavedError extends Schema.TaggedError<GatewayRevocationUnsavedError>()(
  "GatewayRevocationUnsavedError",
  { reason: Schema.Literals(["not_saved", "no_answer"]) },
) {
  override get message() {
    return this.reason === "not_saved"
      ? "The access is cut off now, but the gateway could not save that, so a restart of F10 may bring it back. Free up disk space on the host; the gateway keeps trying."
      : "The access is cut off here, but the gateway did not confirm that it saved that. Check `f10-gateway devices` on the host.";
  }
}

export type NarrowingError = GatewayLinkClosedError | GatewayRevocationUnsavedError;

/**
 * Hands a narrowing to the link. Succeeds once the gateway has it on disk, or, with a protocol 1
 * gateway, which never says, once it is sent: a success doesn't mean it was saved.
 */
export type SendNarrowing = (narrowing: Narrowing) => Effect.Effect<void, NarrowingError>;

export const authenticatedSession = (identity: Identity): AuthenticatedSession => ({
  sessionId: identity.sessionId,
  subject: identity.subject,
  method: GATEWAY_SESSION_METHOD,
  scopes: identity.scopes,
  proofKeyThumbprint: identity.kid,
  expiresAt: DateTime.makeUnsafe(identity.expiresAt),
  ...(identity.guest === undefined ? {} : { guest: identity.guest }),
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
    /**
     * Ends a live gateway session here at once and tells the gateway, the authority; fails when
     * the gateway could not be told or could not save it.
     */
    readonly revoke: (sessionId: AuthSessionId) => Effect.Effect<boolean, NarrowingError>;
    /**
     * Ends every live gateway session but `keep` and tells the gateway, which may know sessions
     * Node hasn't seen. Without a gateway there is nothing to revoke.
     */
    readonly revokeOthers: (keep: AuthSessionId) => Effect.Effect<number, NarrowingError>;
    /** The running link carries narrowings until the scope closes. */
    readonly attach: (send: SendNarrowing) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/gateway/GatewaySessions") {}

const make = Effect.gen(function* () {
  const sessions = new Map<AuthSessionId, Entry>();
  const changed = yield* PubSub.unbounded<AuthSessionId>();
  // Set while a link runs. A server a gateway started has one to ask even before the link runs;
  // one without a gateway has none.
  let send: SendNarrowing | undefined;
  let linked = (yield* ServerConfig.ServerConfig).gatewayFd !== undefined;
  const sendNarrowing = (narrowing: Narrowing) =>
    send === undefined ? Effect.fail(new GatewayLinkClosedError({})) : send(narrowing);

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
      yield* PubSub.publish(changed, sessionId);
      yield* sendNarrowing({ type: "revoke", sessionId });
      return true;
    },
  );

  const revokeOthers: GatewaySessions["Service"]["revokeOthers"] = Effect.fn(
    "GatewaySessions.revokeOthers",
  )(function* (keep) {
    if (!linked) return 0;
    const ended = [...sessions.keys()].filter((id) => id !== keep && endEntry(id));
    yield* publish(ended);
    // Sent even when nothing here was live, and before any SESSIONS arrived.
    yield* sendNarrowing({ type: "revokeOthers", keepSessionId: keep });
    return ended.length;
  });

  const attach: GatewaySessions["Service"]["attach"] = (sender) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        send = sender;
        linked = true;
      }),
      () =>
        Effect.sync(() => {
          if (send === sender) send = undefined;
        }),
    );

  return GatewaySessions.of({
    owns: (sessionId) => sessions.has(sessionId),
    currentGrant,
    awaitInvalidation,
    replace,
    upsert,
    end,
    revoke,
    revokeOthers,
    attach,
  });
});

export const layer = Layer.effect(GatewaySessions, make);
