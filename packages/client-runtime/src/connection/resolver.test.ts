import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ConnectionResolver from "./resolver.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  BearerConnectionCredential,
  type ConnectionCatalogEntry,
  RtcConnectionProfile,
  rtcConnectionId,
  SshConnectionProfile,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RtcConnectionTarget,
  SshConnectionTarget,
  type ConnectionTarget,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import { generateRtcKeys, type RtcKeys } from "@t3tools/shared/rtc/protocol";
import * as RtcClientKeyStore from "../rtc/keyStore.ts";
import { RtcPeerFactory } from "../rtc/peer.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  PullRequestRoutingPermissions,
  pullRequestRoutingConnectionKey,
  makePullRequestRoutingPermissions,
} from "./pullRequestRoutingPermissions.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const SSH_TARGET: DesktopSshEnvironmentTarget = {
  alias: "development",
  hostname: "development.example.test",
  username: "developer",
  port: 22,
};

function catalogEntry(
  target: ConnectionTarget,
  profile: Option.Option<ConnectionProfile> = Option.none(),
): ConnectionCatalogEntry {
  return { target, profile, enabled: true };
}

const makeDependencies = Effect.fn("TestConnectionResolver.makeDependencies")((options?: {
  readonly profiles?: ReadonlyArray<ConnectionProfile>;
  readonly profileStore?: ConnectionProfileStore.ConnectionProfileStore["Service"];
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly authorizeBearer?: RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization["Service"]["authorizeBearer"];
  readonly primaryBearerToken?: string;
  readonly primaryRtc?: ClientCapabilities.PrimaryEnvironmentRtc["Service"];
  readonly prepareSsh?: ClientCapabilities.SshEnvironmentGateway["Service"]["prepare"];
  readonly descriptorProtocolVersion?: number | null | undefined;
  readonly rtcKeys?: ReadonlyArray<readonly [string, RtcKeys]>;
  readonly rtcKeyStore?: RtcClientKeyStore.RtcClientKeyStore["Service"];
  /** Every HTTP request the resolver sends. */
  readonly requests?: Array<string>;
  readonly onRequest?: (url: string) => void;
  readonly peers?: RtcPeerFactory["Service"];
}) => {
  const profiles = new Map(
    (options?.profiles ?? []).map((profile) => [profile.connectionId, profile]),
  );
  const credentials = new Map(options?.credentials ?? []);

  const profileStore = ConnectionProfileStore.ConnectionProfileStore.of({
    get: (connectionId) => Effect.succeed(Option.fromNullishOr(profiles.get(connectionId))),
    put: (profile) => Effect.sync(() => void profiles.set(profile.connectionId, profile)),
    remove: (connectionId) => Effect.sync(() => void profiles.delete(connectionId)),
    update: (connectionId, f) =>
      Effect.sync(() => {
        const profile = profiles.get(connectionId);
        if (profile !== undefined) profiles.set(connectionId, f(profile));
      }),
  });
  const credentialStore = ConnectionCredentialStore.ConnectionCredentialStore.of({
    get: (connectionId) => Effect.succeed(Option.fromNullishOr(credentials.get(connectionId))),
    put: (connectionId, credential) =>
      Effect.sync(() => void credentials.set(connectionId, credential)),
    remove: (connectionId) => Effect.sync(() => void credentials.delete(connectionId)),
  });
  const remote = RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
    authorizeBearer:
      options?.authorizeBearer ??
      ((input) =>
        Effect.succeed({
          environmentId: input.expectedEnvironmentId,
          label: "Authorized bearer environment",
          httpBaseUrl: input.httpBaseUrl,
          socketUrl: "wss://authorized.example.test/ws?wsTicket=bearer",
          httpAuthorization: {
            _tag: "Bearer" as const,
            token: input.bearerToken,
          },
        })),
    authorizeDirectDpop: () => Effect.die("unused"),
    authorizeDirectDpopHttp: () => Effect.die("unused"),
    rememberCheckedDescriptor: () => Effect.void,
    renewDpopBeforeExpiry: () => Effect.die("unused"),
  });
  const ssh = ClientCapabilities.SshEnvironmentGateway.of({
    provision: () => Effect.die("unused"),
    prepare:
      options?.prepareSsh ??
      (() =>
        Effect.succeed({
          bootstrap: {
            target: SSH_TARGET,
            httpBaseUrl: "http://127.0.0.1:4010",
            wsBaseUrl: "ws://127.0.0.1:4010",
            pairingToken: null,
          },
          bearerToken: "ssh-bearer",
        })),
    disconnect: () => Effect.void,
  });

  const layerDependencies = Layer.mergeAll(
    RpcHttp.layerRemoteHttpClient(((input: RequestInfo | URL) => {
      options?.requests?.push(String(input));
      options?.onRequest?.(String(input));
      return Promise.resolve(
        Response.json({
          environmentId: ENVIRONMENT_ID,
          label: "Compatible environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          ...(options?.descriptorProtocolVersion === undefined
            ? { orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION }
            : options.descriptorProtocolVersion === null
              ? {}
              : { orchestrationProtocolVersion: options.descriptorProtocolVersion }),
          capabilities: { repositoryIdentity: true },
        }),
      );
    }) satisfies typeof fetch),
    options?.rtcKeyStore === undefined
      ? RtcClientKeyStore.layerMemory(options?.rtcKeys ?? [])
      : Layer.succeed(RtcClientKeyStore.RtcClientKeyStore, options.rtcKeyStore),
    Layer.succeed(
      RtcPeerFactory,
      options?.peers ?? {
        create: () => {
          throw new Error("unused");
        },
      },
    ),
    Layer.succeed(
      ConnectionProfileStore.ConnectionProfileStore,
      options?.profileStore ?? profileStore,
    ),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, credentialStore),
    Layer.succeed(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({
        bearerToken: Effect.succeed(Option.fromNullishOr(options?.primaryBearerToken)),
      }),
    ),
    Layer.succeed(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "Test Client", deviceType: "desktop", surface: "web" },
      }),
    ),
    Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, remote),
    Layer.succeed(ClientCapabilities.SshEnvironmentGateway, ssh),
    options?.primaryRtc === undefined
      ? Layer.empty
      : Layer.succeed(ClientCapabilities.PrimaryEnvironmentRtc, options.primaryRtc),
  );

  return Effect.succeed(ConnectionResolver.layer.pipe(Layer.provide(layerDependencies)));
});

describe("ConnectionResolver", () => {
  it.effect("prepares an RTC route without HTTP, and blocks it once its keys are gone", () =>
    Effect.gen(function* () {
      const keys = yield* generateRtcKeys();
      const connectionId = rtcConnectionId(ENVIRONMENT_ID);
      const target = new RtcConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        connectionId,
      });
      const profile = new RtcConnectionProfile({
        connectionId,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        rtc: {
          nt: "https://ntfy.example.test",
          mailbox: `f10-in-test-${"M".repeat(22)}`,
          keys: keys.publicKeys,
          clientKid: keys.kid,
        },
      });
      const entry = catalogEntry(target, Option.some(profile));
      const requests: Array<string> = [];
      const paired = yield* ConnectionResolver.ConnectionResolver.pipe(
        Effect.provide(yield* makeDependencies({ rtcKeys: [[connectionId, keys]], requests })),
      );

      const prepared = yield* paired.prepare(entry);

      expect(requests).toEqual([]);
      expect(prepared).toMatchObject({ http: "unavailable", httpAuthorization: null, target });
      expect(prepared.descriptor).toBeUndefined();
      expect(prepared.socketTransport).toBeDefined();
      // Capabilities that move data to HTTP are not offered on a route without it.
      expect(new URL(prepared.socketUrl).searchParams.get("clientCapabilities")).toBe(
        "settingsSecretReferences",
      );

      const lost = yield* ConnectionResolver.ConnectionResolver.pipe(
        Effect.provide(yield* makeDependencies()),
      );
      expect(yield* Effect.flip(lost.prepare(entry))).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        failureCause: "rtc_keys_missing",
      });

      // iOS before the first unlock since boot: the keys are there, just not readable yet.
      const lockedError = new RtcClientKeyStore.RtcKeyStoreError({
        operation: "get",
        cause: new Error("locked"),
        retryable: "locked",
      });
      const locked = yield* ConnectionResolver.ConnectionResolver.pipe(
        Effect.provide(
          yield* makeDependencies({
            rtcKeyStore: {
              get: () => Effect.fail(lockedError),
              put: () => Effect.void,
              remove: () => Effect.void,
            },
          }),
        ),
      );
      expect(yield* Effect.flip(locked.prepare(entry))).toMatchObject({
        _tag: "ConnectionTransientError",
        hop: "device",
      });
      // A transient Android Keystore failure: retried too, with its own copy.
      const busy = yield* ConnectionResolver.ConnectionResolver.pipe(
        Effect.provide(
          yield* makeDependencies({
            rtcKeyStore: {
              get: () =>
                Effect.fail(
                  new RtcClientKeyStore.RtcKeyStoreError({
                    operation: "get",
                    cause: new Error("unavailable"),
                    retryable: "unavailable",
                  }),
                ),
              put: () => Effect.void,
              remove: () => Effect.void,
            },
          }),
        ),
      );
      const busyError = yield* Effect.flip(busy.prepare(entry));
      expect(busyError).toMatchObject({ _tag: "ConnectionTransientError", hop: "device" });
      expect(JSON.stringify(busyError)).toContain("key store is busy");
    }),
  );

  it.effect("saves an answer's STUN server only onto the pairing it answered", () =>
    Effect.gen(function* () {
      const [old, replaced] = [yield* generateRtcKeys(), yield* generateRtcKeys()];
      const connectionId = rtcConnectionId(ENVIRONMENT_ID);
      const profileFor = (keys: RtcKeys) =>
        new RtcConnectionProfile({
          connectionId,
          environmentId: ENVIRONMENT_ID,
          label: "Desk",
          rtc: {
            nt: "https://ntfy.example.test",
            mailbox: `f10-in-test-${"M".repeat(22)}`,
            keys: keys.publicKeys,
            clientKid: keys.kid,
          },
        });
      const stored = new Map<string, ConnectionProfile>([[connectionId, profileFor(replaced)]]);
      const profiles = ConnectionProfileStore.ConnectionProfileStore.of({
        get: (id) => Effect.succeed(Option.fromNullishOr(stored.get(id))),
        put: (profile) => Effect.sync(() => void stored.set(profile.connectionId, profile)),
        remove: (id) => Effect.sync(() => void stored.delete(id)),
        update: (id, f) =>
          Effect.sync(() => {
            const profile = stored.get(id);
            if (profile !== undefined) stored.set(id, f(profile));
          }),
      });
      const stun = "stun:stun.example.test:443";

      // An answer to the replaced pairing lands after the new one was saved.
      yield* ConnectionResolver.saveRtcStun(profiles, connectionId, old.kid, stun);
      expect(stored.get(connectionId)).toEqual(profileFor(replaced));

      yield* ConnectionResolver.saveRtcStun(profiles, connectionId, replaced.kid, stun);
      expect(stored.get(connectionId)).toMatchObject({ rtc: { clientKid: replaced.kid, stun } });

      // A route removed meanwhile stays removed.
      stored.delete(connectionId);
      yield* ConnectionResolver.saveRtcStun(profiles, connectionId, replaced.kid, stun);
      expect(stored.has(connectionId)).toBe(false);
    }),
  );

  it.effect("blocks an old host during discovery before opening orchestration RPC", () =>
    Effect.gen(function* () {
      const layerBroker = yield* makeDependencies({ descriptorProtocolVersion: null });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layerBroker));
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      const error = yield* Effect.flip(broker.prepare(catalogEntry(target)));

      expect(error).toMatchObject({ reason: "unsupported" });
      expect(error.message).toContain("Update T3 Code on Compatible environment");
    }),
  );

  it.effect("dials the desktop's primary over its local transport, and nothing else does", () =>
    Effect.gen(function* () {
      const keys = yield* generateRtcKeys();
      const reads: Array<string> = [];
      const pins = {
        mailbox: `f10-in-test-${"M".repeat(22)}`,
        keys: keys.publicKeys,
        clientKid: keys.kid,
      } as const;
      // Settles with whichever signaling the first offer goes out on.
      let offeredOn: (via: string) => void = () => undefined;
      const firstOffer = new Promise<string>((resolve) => {
        offeredOn = resolve;
      });
      const primaryRtc = ClientCapabilities.PrimaryEnvironmentRtc.of({
        credentials: Effect.sync(() => {
          reads.push("credentials");
          return { pins, keys };
        }),
        signaling: {
          local: true,
          exchange: () =>
            Effect.sync(() => {
              offeredOn("local");
              return Stream.never;
            }),
        },
        onDialError: () => undefined,
      });
      const connectionId = rtcConnectionId(ENVIRONMENT_ID);
      const requests: Array<string> = [];
      const channel = {
        readyState: "connecting",
        bufferedAmount: 0,
        bufferedAmountLowThreshold: 0,
        send: () => {},
        close: () => {},
        addEventListener: () => {},
      };
      const peers = RtcPeerFactory.of({
        create: () => ({
          channel,
          httpChannel: () => ({ ...channel }),
          createOffer: async () => "v=0\r\n",
          acceptAnswer: async () => {},
          remoteCertificates: () => "unsupported",
          onFailed: () => {},
          path: async () => undefined,
          close: () => {},
        }),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
        Effect.provide(
          yield* makeDependencies({
            primaryRtc,
            rtcKeys: [[connectionId, keys]],
            requests,
            onRequest: (url) => {
              if (url.startsWith("https://ntfy.example.test/")) offeredOn("ntfy");
            },
            peers,
          }),
        ),
      );

      // A saved RTC route keeps its own (ntfy) signaling and never reads the window's credentials.
      const route = new RtcConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        connectionId,
      });
      const profile = new RtcConnectionProfile({
        connectionId,
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        rtc: { ...pins, nt: "https://ntfy.example.test" },
      });
      const saved = yield* broker.prepare(catalogEntry(route, Option.some(profile)));
      expect(reads).toEqual([]);
      // Dialing it sends its offer through its own ntfy server, never the window's local signaling.
      const socket = saved.socketTransport!.webSocketConstructor(saved.socketUrl);
      expect(yield* Effect.promise(() => firstOffer)).toBe("ntfy");
      socket.close();
      requests.length = 0;

      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Local environment",
        httpBaseUrl: "https://rtc.invalid/",
        wsBaseUrl: "wss://rtc.invalid/",
      });
      const prepared = yield* broker.prepare(catalogEntry(target));
      expect(reads).toEqual(["credentials"]);
      expect(requests).toEqual([]);
      expect(prepared).toMatchObject({ http: "unavailable", httpAuthorization: null, target });
      expect(prepared.descriptor).toBeUndefined();
      expect(prepared.rtcHttp).toBeDefined();
    }),
  );

  it.effect("prepares a primary environment without remote capabilities", () =>
    Effect.gen(function* () {
      const layerBroker = yield* makeDependencies();
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layerBroker));
      const target = new PrimaryConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        wsBaseUrl: "ws://127.0.0.1:3777",
      });

      expect(yield* broker.prepare(catalogEntry(target))).toEqual({
        environmentId: ENVIRONMENT_ID,
        label: "Primary",
        httpBaseUrl: "http://127.0.0.1:3777",
        socketUrl:
          "ws://127.0.0.1:3777/ws?clientSurface=web&clientDeviceType=desktop&connectionMethod=direct&orchestrationProtocol=2&clientCapabilities=settingsSecretReferences%2ChttpUsageLimitSources",
        httpAuthorization: null,
        target,
        // The shell reads the server's build and shell flags here before the socket opens.
        descriptor: {
          environmentId: ENVIRONMENT_ID,
          label: "Compatible environment",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "0.0.0-test",
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          capabilities: { repositoryIdentity: true },
        },
      });
    }),
  );

  it.effect("offers the saved SSH token on each connect and saves the one it gets back", () =>
    Effect.gen(function* () {
      const offeredTokens = yield* Ref.make<ReadonlyArray<string | undefined>>([]);
      const target = new SshConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "SSH",
        connectionId: "ssh-1",
      });
      const profile = new SshConnectionProfile({
        connectionId: "ssh-1",
        environmentId: ENVIRONMENT_ID,
        label: "SSH",
        target: SSH_TARGET,
      });
      const layerBroker = yield* makeDependencies({
        credentials: [["ssh-1", new BearerConnectionCredential({ token: "revoked-token" })]],
        // The host accepts only the token it paired last; anything else pairs again.
        prepareSsh: (input) =>
          Ref.update(offeredTokens, (tokens) => [...tokens, input.bearerToken]).pipe(
            Effect.as({
              bootstrap: {
                target: input.target,
                httpBaseUrl: "http://127.0.0.1:4010",
                wsBaseUrl: "ws://127.0.0.1:4010",
                pairingToken: null,
              },
              bearerToken: "paired-token",
            }),
          ),
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layerBroker));
      const entry = catalogEntry(target, Option.some(profile));

      const first = yield* broker.prepare(entry);
      const second = yield* broker.prepare(entry);

      expect(yield* Ref.get(offeredTokens)).toEqual(["revoked-token", "paired-token"]);
      expect(first.httpAuthorization).toMatchObject({ token: "paired-token" });
      expect(second.httpAuthorization).toMatchObject({ token: "paired-token" });
    }),
  );

  it.effect.each(["unchanged", "changed", "revocation-failed"] as const)(
    "handles %s SSH routing consent before saving or authorizing",
    (scenario) =>
      Effect.gen(function* () {
        const calls: string[] = [];
        const target = new SshConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "SSH",
          connectionId: "ssh-1",
        });
        const profile = new SshConnectionProfile({
          connectionId: target.connectionId,
          environmentId: ENVIRONMENT_ID,
          label: "SSH",
          target: SSH_TARGET,
        });
        const entry = catalogEntry(target, Option.some(profile));
        const preparedTarget =
          scenario === "unchanged"
            ? SSH_TARGET
            : { ...SSH_TARGET, hostname: "replacement.example.test" };
        const failure = new ConnectionTransientError({
          reason: "remote-unavailable",
          detail: "Could not persist routing consent.",
        });
        const permissions = yield* makePullRequestRoutingPermissions({
          read: Effect.succeed([
            {
              environmentId: ENVIRONMENT_ID,
              connectionKey: pullRequestRoutingConnectionKey(entry)!,
              permission: "read-write",
            },
          ]),
          write: () =>
            Effect.sync(() => {
              calls.push("revoke");
            }).pipe(
              Effect.andThen(scenario === "revocation-failed" ? Effect.fail(failure) : Effect.void),
            ),
        });
        let savedProfile: ConnectionProfile = profile;
        const layerBroker = yield* makeDependencies({
          profileStore: {
            get: () => Effect.sync(() => Option.some(savedProfile)),
            put: (value) =>
              Effect.sync(() => {
                calls.push("profile");
                savedProfile = value;
              }),
            remove: () => Effect.die("unused"),
            update: () => Effect.die("unused"),
          },
          prepareSsh: () =>
            Effect.succeed({
              bootstrap: {
                target: preparedTarget,
                httpBaseUrl: "http://127.0.0.1:4010",
                wsBaseUrl: "ws://127.0.0.1:4010",
                pairingToken: null,
              },
              bearerToken: "ssh-bearer",
            }),
          authorizeBearer: (input) =>
            Effect.sync(() => {
              calls.push("authorize");
              return {
                environmentId: input.expectedEnvironmentId,
                label: "SSH",
                httpBaseUrl: input.httpBaseUrl,
                socketUrl: "ws://127.0.0.1:4010/ws?wsTicket=ssh",
                httpAuthorization: { _tag: "Bearer" as const, token: input.bearerToken },
              };
            }),
        });
        const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(layerBroker),
        );
        const prepare = broker
          .prepare(entry)
          .pipe(Effect.provideService(PullRequestRoutingPermissions, permissions));
        if (scenario === "revocation-failed") {
          expect(yield* Effect.flip(prepare)).toBe(failure);
          expect(savedProfile).toBe(profile);
          expect(calls).toEqual(["revoke"]);
        } else {
          expect((yield* prepare).socketUrl).toContain("wsTicket=ssh");
          expect(savedProfile).toMatchObject({ target: preparedTarget });
          expect(calls).toEqual(
            scenario === "unchanged"
              ? ["profile", "authorize"]
              : ["revoke", "profile", "authorize"],
          );
        }
        expect(yield* permissions.get(entry)).toBe(scenario === "changed" ? "off" : "read-write");
      }),
  );
});
