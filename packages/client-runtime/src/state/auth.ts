import type {
  AuthAccessSnapshot,
  AuthAccessStreamEvent,
  AuthAccessStreamSnapshotEvent,
  AuthCreatePairingCredentialInput,
  AuthRevokeClientSessionInput,
  AuthRevokePairingLinkInput,
} from "@t3tools/contracts/auth";
import { type AuthSessionId, type ThreadId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { RtcGuestShareId } from "@t3tools/contracts/rtc";
import type {
  RtcAuthPairingCreateArgs,
  RtcGatewaySettingsPatch,
  RtcGatewayStatus,
} from "@t3tools/contracts/rtcAuth";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as HttpClient from "effect/http/HttpClient";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  connectionHttpUnavailable,
  isGatewayTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { closeGuestShare } from "../operations/commands.ts";
import { type RtcAuthClient, RtcAuthUnavailable } from "../rtc/authClient.ts";
import { ManagedRelayDpopSigner } from "../relay/managedRelay.ts";
import { subscribe, requestGuarded } from "../rpc/client.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import {
  createEnvironmentCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  createGuardedEnvironmentCommand,
} from "./runtime.ts";

const ACCESS_REQUEST_TIMEOUT_MS = 8_000;

export const EMPTY_AUTH_ACCESS_SNAPSHOT: AuthAccessSnapshot = {
  pairingLinks: [],
  clientSessions: [],
};

function upsertByKey<A>(
  values: ReadonlyArray<A>,
  next: A,
  key: (value: A) => string,
): ReadonlyArray<A> {
  const nextKey = key(next);
  return [...values.filter((value) => key(value) !== nextKey), next];
}

export function applyAuthAccessStreamEvent(
  current: AuthAccessSnapshot,
  event: AuthAccessStreamEvent,
): AuthAccessSnapshot {
  switch (event.type) {
    case "snapshot":
      return event.payload;
    case "pairingLinkUpserted":
      return {
        ...current,
        pairingLinks: upsertByKey(current.pairingLinks, event.payload, (value) => value.id),
      };
    case "pairingLinkRemoved":
      return {
        ...current,
        pairingLinks: current.pairingLinks.filter((value) => value.id !== event.payload.id),
      };
    case "clientUpserted":
      return {
        ...current,
        clientSessions: upsertByKey(
          current.clientSessions,
          event.payload,
          (value) => value.sessionId,
        ),
      };
    case "clientRemoved":
      return {
        ...current,
        clientSessions: current.clientSessions.filter(
          (value) => value.sessionId !== event.payload.sessionId,
        ),
      };
  }
}

function projectAuthAccessSnapshot(
  current: AuthAccessSnapshot,
  event: AuthAccessStreamEvent,
): readonly [AuthAccessSnapshot, ReadonlyArray<AuthAccessStreamEvent>] {
  const snapshot = applyAuthAccessStreamEvent(current, event);
  const projected: AuthAccessStreamSnapshotEvent = {
    version: 1,
    revision: event.revision,
    type: "snapshot",
    payload: snapshot,
  };
  return [snapshot, [projected]];
}

/**
 * Asks for the access snapshot again and returns the one held until the answer arrives. Every
 * other snapshot from then on was read after this call.
 */
export function rereadAuthAccess<E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<AuthAccessStreamEvent, E>>,
): AuthAccessSnapshot | null {
  registry.refresh(atom);
  const event = AsyncResult.getOrElse(registry.get(atom), () => null);
  return event?.type === "snapshot" ? event.payload : null;
}

/**
 * A route without HTTP revokes over its socket. Others keep HTTP, which hosts that predate these
 * RPCs still serve; an RTC host always has them.
 */
const overSocketWithoutHttp = Effect.fn("clientRuntime.state.auth.overSocketWithoutHttp")(
  function* <A, E1, R1, E2, R2>(rpc: Effect.Effect<A, E1, R1>, http: Effect.Effect<A, E2, R2>) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    return connectionHttpUnavailable(prepared) ? yield* rpc : yield* http;
  },
);

const isRtcRoute = (supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"]) =>
  isGatewayTarget(supervisor.target);

/**
 * On an RTC route (the desktop's own gateway-fronted primary too) the environment's gateway manages access, over the current peer's "f10-auth"
 * channel; Node never sees it. Other routes (upstream servers, dev direct) keep Node's RPC/HTTP.
 */
const viaGatewayOr = Effect.fn("clientRuntime.state.auth.viaGatewayOr")(function* <A, E1, E2, R2>(
  gateway: (auth: RtcAuthClient) => Effect.Effect<A, E1>,
  node: Effect.Effect<A, E2, R2>,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (!isRtcRoute(supervisor)) return yield* node;
  const auth = gatewayAuthOf(yield* SubscriptionRef.get(supervisor.prepared));
  if (Option.isNone(auth)) return yield* new RtcAuthUnavailable({ reason: "not_connected" });
  return yield* gateway(auth.value);
});

const viaGateway = <A, E>(gateway: (auth: RtcAuthClient) => Effect.Effect<A, E>) =>
  viaGatewayOr(gateway, Effect.fail(new RtcAuthUnavailable({ reason: "no_gateway" })));

/**
 * The gateway makes the link and Node says which thread it opens. The URL holds the guest's key, so
 * it comes from the gateway and never reaches Node.
 */
const createGuestShare = Effect.fn("clientRuntime.state.auth.createGuestShare")(function* (input: {
  readonly threadId: ThreadId;
}) {
  const { shareId, url } = yield* viaGateway((auth) => auth.request("guest.create", {}));
  const { share } = yield* requestGuarded(WS_METHODS.guestShareCreate, {
    threadId: input.threadId,
    shareId,
  }).pipe(
    // Node revokes it too, once it knows; this also covers a Node that never heard.
    Effect.onError(() =>
      viaGateway((auth) => auth.request("guest.revoke", { shareId })).pipe(Effect.ignore),
    ),
  );
  return { url, share };
});

/** The server ends the guest's pages in words; the gateway cuts them off, so it gets to act second. */
const GOODBYE = Duration.millis(300);
/** A server that doesn't answer can't keep the guest in. */
const GOODBYE_WITHIN = Duration.seconds(2);

/**
 * Removes a guest where the gateway's own answer matters: it says when it could not save the
 * change, which a removal through the server can't. `threadId` is null when no thread has the guest.
 */
export const revokeGuest = Effect.fn("clientRuntime.state.auth.revokeGuest")(function* (input: {
  readonly shareId: RtcGuestShareId;
  readonly threadId: ThreadId | null;
}) {
  if (input.threadId !== null) {
    yield* closeGuestShare({
      threadId: input.threadId,
      shareId: GuestShareId.make(input.shareId),
    }).pipe(
      Effect.andThen(Effect.sleep(GOODBYE)),
      Effect.timeoutOption(GOODBYE_WITHIN),
      Effect.ignore,
    );
  }
  return yield* viaGateway((auth) => auth.request("guest.revoke", { shareId: input.shareId }));
});

/** Node only: on an RTC route the gateway alone grants access, so this never reaches Node there. */
const nodeOnly = Effect.fn("clientRuntime.state.auth.nodeOnly")(function* <A, E, R>(
  node: Effect.Effect<A, E, R>,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  if (isRtcRoute(supervisor)) return yield* new RtcAuthUnavailable({ reason: "unsupported" });
  return yield* node;
});

const gatewayAuthOf = (prepared: Option.Option<PreparedConnection>) =>
  Option.flatMapNullishOr(prepared, (current) => current.rtcHttp?.auth);

const isRtcAuthUnavailable = Schema.is(RtcAuthUnavailable);
/** Ends with the session: the next one subscribes again. */
const isSessionLoss = (error: unknown) =>
  isRtcAuthUnavailable(error) &&
  (error.reason === "closed" || error.reason === "not_connected" || error.reason === "timeout");

/** `viaGatewayOr` for a stream: on an RTC route it subscribes again on each new session. */
export const followGatewayOr = <A, E1, E2, R2>(
  gateway: (auth: RtcAuthClient) => Stream.Stream<A, E1>,
  node: Stream.Stream<A, E2, R2>,
): Stream.Stream<A, E1 | E2, R2 | EnvironmentSupervisor.EnvironmentSupervisor> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      if (!isRtcRoute(supervisor)) return Stream.mapError(node, (error): E1 | E2 => error);
      return SubscriptionRef.changes(supervisor.session).pipe(
        Stream.switchMap((session) =>
          Option.isNone(session)
            ? Stream.empty
            : Stream.unwrap(
                Effect.map(SubscriptionRef.get(supervisor.prepared), (prepared) =>
                  Option.match(gatewayAuthOf(prepared), {
                    onNone: (): Stream.Stream<A, E1> => Stream.empty,
                    onSome: (auth) =>
                      gateway(auth).pipe(Stream.catchIf(isSessionLoss, () => Stream.empty)),
                  }),
                ),
              ),
        ),
      );
    }),
  );

const gatewayAccessChanges = (auth: RtcAuthClient) =>
  auth
    .subscribe("access.subscribe")
    .pipe(
      Stream.map((update): AuthAccessStreamEvent =>
        update._tag === "Initial"
          ? { version: 1, revision: 0, type: "snapshot", payload: update.value }
          : update.value,
      ),
    );

export const createGuestShareCommand = <R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) =>
  createGuardedEnvironmentCommand(runtime, {
    label: "environment-data:server:guest-share:create",
    tag: WS_METHODS.guestShareCreate,
    execute: createGuestShare,
  });

/** Access management runs on the chosen environment with this client's own session there. */
export function createAuthEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<
    EnvironmentRegistry | HttpClient.HttpClient | SecureRandom.SecureRandom | R,
    E
  >,
) {
  return {
    /** This client's device key, which an environment knows it by; null while unknown. */
    deviceKeyAtom: runtime
      .atom(
        Effect.serviceOption(ManagedRelayDpopSigner).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed(null),
              onSome: (signer): Effect.Effect<string | null, unknown> => signer.thumbprint,
            }),
          ),
          Effect.orElseSucceed(() => null),
        ),
      )
      .pipe(Atom.map((result) => AsyncResult.getOrElse(result, () => null))),
    createPairingCredential: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-create-pairing-credential",
      execute: (input: AuthCreatePairingCredentialInput) =>
        nodeOnly(
          executeConnectedEnvironmentHttpRequest({
            group: "auth",
            method: "POST",
            url: (urls) => urls.pairingCredential(),
            timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
            request: ({ client, headers }) => client.pairingCredential({ headers, payload: input }),
          }),
        ),
    }),
    revokePairingLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auth-revoke-pairing-link",
      tag: WS_METHODS.authRevokePairingLink,
      execute: (input: AuthRevokePairingLinkInput) =>
        viaGatewayOr(
          (auth) => auth.request("pairing.revoke", { pairingLinkId: input.id }),
          overSocketWithoutHttp(
            requestGuarded(WS_METHODS.authRevokePairingLink, input),
            executeConnectedEnvironmentHttpRequest({
              group: "auth",
              method: "POST",
              url: (urls) => urls.revokePairingLink(),
              timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
              request: ({ client, headers }) =>
                client.revokePairingLink({ headers, payload: input }),
            }),
          ),
        ),
    }),
    revokeClient: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auth-revoke-client",
      tag: WS_METHODS.authRevokeClient,
      execute: (input: AuthRevokeClientSessionInput) =>
        viaGatewayOr(
          (auth) => auth.request("device.revoke", { sessionId: input.sessionId }),
          overSocketWithoutHttp(
            requestGuarded(WS_METHODS.authRevokeClient, input),
            executeConnectedEnvironmentHttpRequest({
              group: "auth",
              method: "POST",
              url: (urls) => urls.revokeClient(),
              timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
              request: ({ client, headers }) => client.revokeClient({ headers, payload: input }),
            }),
          ),
        ),
    }),
    revokeOtherClients: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auth-revoke-other-clients",
      tag: WS_METHODS.authRevokeOtherClients,
      execute: (input) =>
        viaGatewayOr(
          (auth) => auth.request("device.revokeOthers", {}),
          overSocketWithoutHttp(
            requestGuarded(WS_METHODS.authRevokeOtherClients, input),
            executeConnectedEnvironmentHttpRequest({
              group: "auth",
              method: "POST",
              url: (urls) => urls.revokeOtherClients(),
              timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
              request: ({ client, headers }) => client.revokeOtherClients({ headers }),
            }),
          ),
        ),
    }),
    /** Renames a device in the gateway's list: any with `access:write`, else only this one. */
    renameDevice: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-rename-device",
      execute: (input: { readonly sessionId: AuthSessionId; readonly label: string }) =>
        viaGateway((auth) => auth.request("device.rename", input)),
    }),
    revokeGuest: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-revoke-guest",
      execute: revokeGuest,
    }),
    /** The server follows the gateway here, and the guest's pages have nothing to be told. */
    revokeGuestLink: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-revoke-guest-link",
      execute: (input: { readonly shareId: RtcGuestShareId }) =>
        viaGateway((auth) => auth.request("guest.revokeLink", input)),
    }),
    /** End-to-end encrypted pairing: the link carries the code in its fragment, never to a host. */
    rtcCreatePairingLink: createEnvironmentCommand(runtime, {
      label: "environment-data:server:rtc-create-pairing-link",
      execute: (input: RtcAuthPairingCreateArgs) =>
        viaGateway((auth) => auth.request("pairing.create", input)),
    }),
    /** Tests the gateway's saved ntfy settings. */
    rtcTestSignaling: createEnvironmentCommand(runtime, {
      label: "environment-data:server:rtc-test-signaling",
      execute: (_input: object) => viaGateway((auth) => auth.request("settings.test", {})),
    }),
    /** The gateway's status (RTC routes only; other routes never emit). */
    rtcStatus: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:rtc-status",
      idleTtlMs: 0,
      subscribe: (_input: object) =>
        followGatewayOr(
          (auth) =>
            auth
              .subscribe("status.subscribe")
              .pipe(Stream.map((update): RtcGatewayStatus => update.value)),
          Stream.never,
        ),
    }),
    /** The gateway's remote access settings (RTC routes only). */
    gatewaySettings: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:server:rtc-gateway-settings",
      execute: (_input: null) => viaGateway((auth) => auth.request("settings.get", {})),
    }),
    /** Answers the settings as saved. */
    updateGatewaySettings: createEnvironmentCommand(runtime, {
      label: "environment-data:server:rtc-gateway-settings-update",
      execute: (input: RtcGatewaySettingsPatch) =>
        viaGateway((auth) => auth.request("settings.update", input)),
    }),
    accessChanges: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:auth-access-changes",
      subscribe: (_input: null) =>
        followGatewayOr(gatewayAccessChanges, subscribe(WS_METHODS.subscribeAuthAccess, {})).pipe(
          Stream.mapAccum(() => EMPTY_AUTH_ACCESS_SNAPSHOT, projectAuthAccessSnapshot),
        ),
    }),
  };
}
