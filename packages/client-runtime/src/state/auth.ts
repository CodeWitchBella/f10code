import type {
  AuthAccessSnapshot,
  AuthAccessStreamEvent,
  AuthAccessStreamSnapshotEvent,
  AuthCreatePairingCredentialInput,
  AuthRevokeClientSessionInput,
  AuthRevokePairingLinkInput,
} from "@t3tools/contracts";
import { WS_METHODS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { HttpClient } from "effect/http";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom } from "effect/reactivity";

import { connectionHttpUnavailable } from "../connection/model.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { requestGuarded, subscribe } from "../rpc/client.ts";
import { executeConnectedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import {
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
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

/** Access management runs on the chosen environment with this client's own session there. */
export function createAuthEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  return {
    createPairingCredential: createEnvironmentCommand(runtime, {
      label: "environment-data:server:auth-create-pairing-credential",
      execute: (input: AuthCreatePairingCredentialInput) =>
        executeConnectedEnvironmentHttpRequest({
          group: "auth",
          method: "POST",
          url: (urls) => urls.pairingCredential(),
          timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
          request: ({ client, headers }) => client.pairingCredential({ headers, payload: input }),
        }),
    }),
    revokePairingLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auth-revoke-pairing-link",
      tag: WS_METHODS.authRevokePairingLink,
      execute: (input: AuthRevokePairingLinkInput) =>
        overSocketWithoutHttp(
          requestGuarded(WS_METHODS.authRevokePairingLink, input),
          executeConnectedEnvironmentHttpRequest({
            group: "auth",
            method: "POST",
            url: (urls) => urls.revokePairingLink(),
            timeoutMs: ACCESS_REQUEST_TIMEOUT_MS,
            request: ({ client, headers }) => client.revokePairingLink({ headers, payload: input }),
          }),
        ),
    }),
    revokeClient: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auth-revoke-client",
      tag: WS_METHODS.authRevokeClient,
      execute: (input: AuthRevokeClientSessionInput) =>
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
    }),
    revokeOtherClients: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:auth-revoke-other-clients",
      tag: WS_METHODS.authRevokeOtherClients,
      execute: (input) =>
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
    }),
    /** End-to-end encrypted pairing: the link carries the code in its fragment, never to a host. */
    rtcCreatePairingLink: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:rtc-create-pairing-link",
      tag: WS_METHODS.rtcCreatePairingLink,
    }),
    rtcTestSignaling: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:server:rtc-test-signaling",
      tag: WS_METHODS.rtcTestSignaling,
    }),
    rtcStatus: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:rtc-status",
      tag: WS_METHODS.rtcSubscribeStatus,
      idleTtlMs: 0,
    }),
    accessChanges: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:server:auth-access-changes",
      subscribe: (_input: null) =>
        subscribe(WS_METHODS.subscribeAuthAccess, {}).pipe(
          Stream.mapAccum(() => EMPTY_AUTH_ACCESS_SNAPSHOT, projectAuthAccessSnapshot),
        ),
    }),
  };
}
