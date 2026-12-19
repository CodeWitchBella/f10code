import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import type {
  AuthClientPresentationMetadata,
  ExecutionEnvironmentDescriptor,
  RtcEnvironmentPins,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import {
  appendClientConnectionParams,
  type ClientOwnerParams,
  readClientOwnerParams,
} from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  RtcConnectionProfile,
  SshConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  credentialMissingError,
  environmentMismatchError,
  mapRemoteEnvironmentError,
  profileMissingError,
} from "./errors.ts";
import {
  PullRequestRoutingPermissions,
  pullRequestRoutingConnectionKey,
} from "./pullRequestRoutingPermissions.ts";
import type {
  BearerConnectionTarget,
  ConnectionTarget,
  PreparedConnection,
  PrimaryConnectionTarget,
  RtcConnectionTarget,
  SshConnectionTarget,
} from "./model.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import {
  appendOrchestrationProtocol,
  orchestrationProtocolCompatibilityError,
} from "./compatibility.ts";
import { credentialConnectionId } from "./routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import {
  makeRtcWebSocket,
  RTC_SOCKET_OPEN_TIMEOUT,
  type RtcDialError,
  type RtcSignalingTransport,
} from "../rtc/dialer.ts";
import type { RtcKeys } from "@t3tools/shared/rtc/protocol";
import { rtcKeysMissingError, rtcUnsupportedError } from "../rtc/failures.ts";
import * as RtcClientKeyStore from "../rtc/keyStore.ts";
import { makeRtcHttpLink, RtcHttpBridge } from "../rtc/httpLink.ts";
import { RtcDialGate, RtcPeerFactory } from "../rtc/peer.ts";
import { RtcCrypto } from "@t3tools/shared/rtc/rtcCrypto";

export class ConnectionResolver extends Context.Service<
  ConnectionResolver,
  {
    readonly prepare: (
      entry: ConnectionCatalogEntry,
    ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
    /**
     * Authorizes a socket without the orchestration protocol gate, for hosts
     * too old to connect normally. Only update RPCs may run over it.
     */
    readonly prepareForUpdate: (entry: ConnectionCatalogEntry) => Effect.Effect<
      {
        readonly prepared: PreparedConnection;
        readonly descriptor: ExecutionEnvironmentDescriptor;
      },
      ConnectionAttemptError
    >;
  }
>()("@t3tools/client-runtime/connection/resolver/ConnectionResolver") {}

const isBearerProfile = Schema.is(BearerConnectionProfile);
const isSshProfile = Schema.is(SshConnectionProfile);
const isRtcProfile = Schema.is(RtcConnectionProfile);

/** The stored RTC profile, while it is still the pairing whose keys are `clientKid`. */
const storedRtcProfile = Effect.fn("clientRuntime.connection.storedRtcProfile")(function* (
  profiles: ConnectionProfileStore.ConnectionProfileStore["Service"],
  connectionId: string,
  clientKid: string,
) {
  const stored = yield* profiles.get(connectionId);
  return Option.filter(
    stored,
    (profile): profile is RtcConnectionProfile =>
      isRtcProfile(profile) && profile.rtc.clientKid === clientKid,
  );
});

/**
 * Saves the STUN server an answer named onto the stored profile. A replace-pairing reuses the
 * connection id with new keys, and a removed route has no profile: neither may get these pins.
 */
export const saveRtcStun = Effect.fn("clientRuntime.connection.saveRtcStun")(function* (
  profiles: ConnectionProfileStore.ConnectionProfileStore["Service"],
  connectionId: string,
  clientKid: string,
  stun: string | undefined,
) {
  yield* profiles.update(connectionId, (profile) => {
    if (!isRtcProfile(profile) || profile.rtc.clientKid !== clientKid) return profile;
    const { stun: _previous, ...rest } = profile.rtc;
    return new RtcConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: profile.environmentId,
      label: profile.label,
      rtc: stun === undefined ? rest : { ...rest, stun },
    });
  });
});

/**
 * The RTC socket's nominal origin, and the HTTP base URL where no bridge serves HTTP over the
 * channel: a reserved name that resolves nowhere, so nothing reaches a real host by mistake.
 */
const RTC_HTTP_BASE_URL = "https://rtc.invalid/";
const isBearerCredential = Schema.is(BearerConnectionCredential);

function primarySocketUrl(
  target: PrimaryConnectionTarget,
  clientMetadata: AuthClientPresentationMetadata | undefined,
  owners: ClientOwnerParams,
): string {
  const url = new URL(target.wsBaseUrl);
  if (url.pathname === "" || url.pathname === "/") {
    url.pathname = "/ws";
  }
  appendClientConnectionParams(url, clientMetadata, "direct", owners);
  return url.toString();
}

const makePrimaryBroker = Effect.fn("clientRuntime.connection.broker.makePrimary")(function* () {
  const auth = yield* ClientCapabilities.PrimaryEnvironmentAuth;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  const localRtc = yield* Effect.serviceOption(ClientCapabilities.PrimaryEnvironmentRtc);
  const prepareRtc = yield* makeRtcPreparer();

  return Effect.fn("clientRuntime.connection.broker.primary")(function* (
    target: PrimaryConnectionTarget,
  ) {
    if (Option.isSome(localRtc)) {
      const { pins, keys } = yield* localRtc.value.credentials;
      return yield* prepareRtc({
        target,
        pins,
        keys,
        signaling: localRtc.value.signaling,
        onDialError: localRtc.value.onDialError,
      });
    }
    const bearerToken = yield* auth.bearerToken;
    if (Option.isNone(bearerToken)) {
      return {
        environmentId: target.environmentId,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: primarySocketUrl(target, presentation.metadata, yield* readClientOwnerParams),
        httpAuthorization: null,
        target,
      } satisfies PreparedConnection;
    }

    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
      bearerToken: bearerToken.value,
      connectionMethod: "direct",
    });
    return {
      ...authorized,
      target,
    } satisfies PreparedConnection;
  });
});

const makeBearerBroker = Effect.fn("clientRuntime.connection.broker.makeBearer")(function* () {
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.bearer")(function* (
    entry: ConnectionCatalogEntry & { readonly target: BearerConnectionTarget },
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isBearerProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg`Connection profile ${{ connectionId: target.connectionId }} is not a bearer connection.`,
        ),
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    const credential = yield* credentials.get(credentialConnectionId(target.connectionId)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(credentialMissingError(target.connectionId)),
          onSome: Effect.succeed,
        }),
      ),
    );
    const authorized =
      credential._tag === "DpopConnectionCredential"
        ? yield* remote.authorizeDirectDpop({
            expectedEnvironmentId: target.environmentId,
            connectionId: credentialConnectionId(target.connectionId),
            httpBaseUrl: profile.httpBaseUrl,
            wsBaseUrl: profile.wsBaseUrl,
          })
        : yield* remote.authorizeBearer({
            expectedEnvironmentId: target.environmentId,
            httpBaseUrl: profile.httpBaseUrl,
            wsBaseUrl: profile.wsBaseUrl,
            bearerToken: credential.token,
            connectionMethod: "direct",
          });
    return {
      ...authorized,
      target,
    } satisfies PreparedConnection;
  });
});

const makeSshBroker = Effect.fn("clientRuntime.connection.broker.makeSsh")(function* () {
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;

  return Effect.fn("clientRuntime.connection.broker.ssh")(function* (
    entry: ConnectionCatalogEntry & { readonly target: SshConnectionTarget },
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isSshProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg`Connection profile ${{ connectionId: target.connectionId }} is not an SSH connection.`,
        ),
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    // Each pairing adds a session on the host, so connects reuse the saved token.
    const saved = Option.getOrUndefined(yield* credentials.get(target.connectionId));
    const savedToken = saved !== undefined && isBearerCredential(saved) ? saved.token : undefined;
    const prepared = yield* ssh.prepare({
      connectionId: target.connectionId,
      expectedEnvironmentId: target.environmentId,
      target: profile.target,
      ...(savedToken === undefined ? {} : { bearerToken: savedToken }),
    });
    if (prepared.bearerToken !== savedToken) {
      yield* credentials.put(
        target.connectionId,
        new BearerConnectionCredential({ token: prepared.bearerToken }),
      );
    }
    const preparedProfile = new SshConnectionProfile({
      connectionId: profile.connectionId,
      environmentId: profile.environmentId,
      label: profile.label,
      target: prepared.bootstrap.target,
    });
    if (
      pullRequestRoutingConnectionKey(entry) !==
      pullRequestRoutingConnectionKey({ ...entry, profile: Option.some(preparedProfile) })
    ) {
      const permissions = yield* PullRequestRoutingPermissions;
      yield* permissions.forget(target.environmentId);
    }
    yield* profiles.put(preparedProfile);
    const authorized = yield* remote.authorizeBearer({
      expectedEnvironmentId: target.environmentId,
      httpBaseUrl: prepared.bootstrap.httpBaseUrl,
      wsBaseUrl: prepared.bootstrap.wsBaseUrl,
      bearerToken: prepared.bearerToken,
      connectionMethod: "ssh",
    });
    return {
      ...authorized,
      target,
    } satisfies PreparedConnection;
  });
});

/** What every RTC route prepares once it has pins and keys, whatever carries its signaling. */
const makeRtcPreparer = Effect.fn("clientRuntime.connection.broker.makeRtcPreparer")(function* () {
  const peers = yield* Effect.serviceOption(RtcPeerFactory);
  const dialGate = yield* Effect.serviceOption(RtcDialGate);
  const httpBridge = yield* Effect.serviceOption(RtcHttpBridge);
  // The socket dials outside this context; a platform's native crypto must go with it.
  const crypto = yield* RtcCrypto;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;

  return Effect.fn("clientRuntime.connection.broker.prepareRtc")(function* <
    T extends PreparedConnection["target"],
  >(input: {
    readonly target: T;
    readonly pins: RtcEnvironmentPins;
    readonly keys: RtcKeys;
    readonly signaling?: RtcSignalingTransport;
    readonly saveStun?: (stun: string | undefined) => Effect.Effect<void>;
    readonly onDialError?: (error: RtcDialError) => void;
  }) {
    const { target } = input;
    if (Option.isNone(peers)) return yield* rtcUnsupportedError();
    const base = Context.make(RtcPeerFactory, peers.value).pipe(
      Context.add(HttpClient.HttpClient, httpClient),
      Context.add(RtcCrypto, crypto),
    );
    const context = Option.isSome(dialGate) ? Context.add(base, RtcDialGate, dialGate.value) : base;
    const socketUrl = new URL("/ws", RTC_HTTP_BASE_URL.replace(/^https:/, "wss:"));
    appendClientConnectionParams(
      socketUrl,
      presentation.metadata,
      undefined,
      yield* readClientOwnerParams,
    );
    const httpBaseUrl = Option.match(httpBridge, {
      onNone: () => RTC_HTTP_BASE_URL,
      onSome: (bridge) => bridge.baseUrl(target.environmentId),
    });
    const http = makeRtcHttpLink({
      environmentId: target.environmentId,
      baseUrl: httpBaseUrl,
      bridge: httpBridge,
    });
    return {
      environmentId: target.environmentId,
      label: target.label,
      httpBaseUrl,
      socketUrl: socketUrl.toString(),
      httpAuthorization: null,
      // Until the supervisor sees the link ready.
      http: "unavailable",
      rtcHttp: http.link,
      socketTransport: {
        webSocketConstructor: (url) =>
          makeRtcWebSocket(
            context,
            {
              environmentId: target.environmentId,
              pins: input.pins,
              keys: input.keys,
              query: new URL(url).search.replace(/^\?/, ""),
              ...(input.signaling === undefined ? {} : { signaling: input.signaling }),
              ...(input.saveStun === undefined ? {} : { saveStun: input.saveStun }),
              ...(input.onDialError === undefined ? {} : { onDialError: input.onDialError }),
            },
            http.attach,
          ),
        // A gated dial is held in the background and times out each foreground try itself.
        openTimeout: Option.isSome(dialGate) ? Duration.infinity : RTC_SOCKET_OPEN_TIMEOUT,
      },
      target,
    } satisfies PreparedConnection;
  });
});

const makeRtcBroker = Effect.fn("clientRuntime.connection.broker.makeRtc")(function* () {
  const keyStore = yield* Effect.serviceOption(RtcClientKeyStore.RtcClientKeyStore);
  const peers = yield* Effect.serviceOption(RtcPeerFactory);
  const profiles = yield* ConnectionProfileStore.ConnectionProfileStore;
  const prepare = yield* makeRtcPreparer();

  return Effect.fn("clientRuntime.connection.broker.rtc")(function* (
    entry: ConnectionCatalogEntry & { readonly target: RtcConnectionTarget },
  ) {
    const target = entry.target;
    const profile = yield* Effect.fromOption(entry.profile, () =>
      profileMissingError(target.connectionId),
    );
    if (!isRtcProfile(profile)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(
          msg`Connection profile ${{ connectionId: target.connectionId }} is not an end-to-end encrypted connection.`,
        ),
      });
    }
    if (profile.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: profile.environmentId,
      });
    }
    if (Option.isNone(keyStore) || Option.isNone(peers)) return yield* rtcUnsupportedError();
    const keys = yield* keyStore.value.get(target.connectionId).pipe(
      Effect.tapError((error) => Effect.logWarning("Could not read RTC keys.", { error })),
      Effect.mapError((error) =>
        error.retryable !== undefined
          ? new ConnectionTransientError({
              reason: "remote-unavailable",
              ...translatableDetail(
                error.retryable === "locked"
                  ? msg("Unlock this device to read its end-to-end encryption keys.")
                  : msg("This device's key store is busy. Trying again."),
              ),
              hop: "device",
            })
          : new ConnectionBlockedError({
              reason: "configuration",
              ...translatableDetail(
                msg("This device could not read its end-to-end encryption keys."),
              ),
              hop: "device",
            }),
      ),
    );
    // Keys that are gone, or not the ones this environment paired, can't be recovered.
    if (Option.isNone(keys) || keys.value.kid !== profile.rtc.clientKid) {
      return yield* rtcKeysMissingError();
    }
    // The store, not the registry's entry, has the STUN server earlier answers saved.
    const stored = yield* storedRtcProfile(
      profiles,
      target.connectionId,
      profile.rtc.clientKid,
    ).pipe(Effect.orElseSucceed(() => Option.none<RtcConnectionProfile>()));
    let pins = Option.isSome(stored) ? stored.value.rtc : profile.rtc;
    const saveStun = (stun: string | undefined) => {
      const { stun: _previous, ...rest } = pins;
      pins = stun === undefined ? rest : { ...rest, stun };
      return saveRtcStun(profiles, target.connectionId, pins.clientKid, stun).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not save the environment's STUN server.", { error }),
        ),
      );
    };
    return yield* prepare({ target, pins, keys: keys.value, saveStun });
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const primary = yield* makePrimaryBroker();
  const bearer = yield* makeBearerBroker();
  const ssh = yield* makeSshBroker();
  const rtc = yield* makeRtcBroker();
  const httpClient = yield* HttpClient.HttpClient;

  const authorize = Effect.fn("clientRuntime.connection.broker.authorize")(function* (
    entry: ConnectionCatalogEntry,
  ) {
    const target: ConnectionTarget = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
    });
    const authorized: PreparedConnection & {
      readonly descriptor?: ExecutionEnvironmentDescriptor;
    } = yield* (() => {
      switch (target._tag) {
        case "PrimaryConnectionTarget":
          return primary(target);
        case "BearerConnectionTarget":
          return bearer({ ...entry, target });
        case "SshConnectionTarget":
          return ssh({ ...entry, target });
        case "RtcConnectionTarget":
          return rtc({ ...entry, target });
      }
    })();
    // The answer's signed `srv` checks compatibility instead: there is no HTTP to ask.
    if (authorized.rtcHttp !== undefined) return { prepared: authorized, descriptor: undefined };
    const { descriptor: authorizedDescriptor, ...prepared } = authorized;
    const descriptor =
      authorizedDescriptor ??
      (yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: prepared.httpBaseUrl,
      }).pipe(
        Effect.mapError(mapRemoteEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ));
    if (descriptor.environmentId !== target.environmentId) {
      return yield* environmentMismatchError({
        expected: target.environmentId,
        actual: descriptor.environmentId,
      });
    }
    return { prepared, descriptor };
  });

  const prepare = Effect.fn("clientRuntime.connection.broker.prepare")(function* (
    entry: ConnectionCatalogEntry,
  ) {
    const { prepared, descriptor } = yield* authorize(entry);
    if (descriptor === undefined) {
      return {
        ...prepared,
        socketUrl: appendOrchestrationProtocol(prepared.socketUrl, { http: false }),
      };
    }
    const compatibilityError = orchestrationProtocolCompatibilityError(descriptor);
    if (compatibilityError !== null) {
      return yield* compatibilityError;
    }
    return {
      ...prepared,
      descriptor,
      socketUrl: appendOrchestrationProtocol(prepared.socketUrl),
    };
  });

  // Updating an outdated host runs over HTTP, which an RTC route does not carry.
  const prepareForUpdate = Effect.fn("clientRuntime.connection.broker.prepareForUpdate")(function* (
    entry: ConnectionCatalogEntry,
  ) {
    const { prepared, descriptor } = yield* authorize(entry);
    if (descriptor === undefined) return yield* rtcUnsupportedError();
    return { prepared, descriptor };
  });

  return ConnectionResolver.of({ prepare, prepareForUpdate });
});

export const layer = Layer.effect(ConnectionResolver, make);
