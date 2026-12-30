import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { makeFakeDpopSigner } from "../../testkit/FakeDpopSigner.ts";
import { makeInMemoryStorage } from "../../testkit/FakePlatform.ts";
import * as ConnectionResolver from "./resolver.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  BearerConnectionCredential,
  type ConnectionCatalogEntry,
  RtcConnectionProfile,
  rtcConnectionId,
  type ConnectionCredential,
  type ConnectionProfile,
} from "./catalog.ts";
import {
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

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

function catalogEntry(
  target: ConnectionTarget,
  profile: Option.Option<ConnectionProfile> = Option.none(),
): ConnectionCatalogEntry {
  return { target, profile, enabled: true };
}

const makeDependencies = Effect.fn("TestConnectionResolver.makeDependencies")((options?: {
  readonly credentials?: ReadonlyArray<readonly [string, ConnectionCredential]>;
  readonly profiles?: ReadonlyArray<ConnectionProfile>;
  readonly primaryRtc?: ClientCapabilities.PrimaryEnvironmentRtc["Service"];
  readonly rtcKeys?: ReadonlyArray<readonly [string, RtcKeys]>;
  readonly rtcKeyStore?: RtcClientKeyStore.RtcClientKeyStore["Service"];
  /** Every HTTP request the resolver sends. */
  readonly requests?: Array<string>;
  readonly onRequest?: (url: string) => void;
  readonly peers?: RtcPeerFactory["Service"];
}) => {
  const storage = makeInMemoryStorage();
  for (const [connectionId, credential] of options?.credentials ?? []) {
    storage.credentials.set(connectionId, credential);
  }
  for (const profile of options?.profiles ?? []) {
    storage.profiles.set(profile.connectionId, profile);
  }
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
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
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
    storage.makeLayer(),
    makeFakeDpopSigner().layer,
    Layer.succeed(
      ClientCapabilities.PrimaryEnvironmentAuth,
      ClientCapabilities.PrimaryEnvironmentAuth.of({
        bearerToken: Effect.succeedNone,
      }),
    ),
    Layer.succeed(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "Test Client", deviceType: "desktop", surface: "web" },
      }),
    ),
    options?.primaryRtc === undefined
      ? Layer.empty
      : Layer.succeed(ClientCapabilities.PrimaryEnvironmentRtc, options.primaryRtc),
  );

  return Effect.succeed(
    ConnectionResolver.layer.pipe(
      Layer.provide(RemoteEnvironmentAuthorization.layerWithOptions()),
      Layer.provide(layerDependencies),
    ),
  );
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

  it.effect("dials with the pairing another tab replaced this one with", () =>
    Effect.gen(function* () {
      const [old, replacement] = [yield* generateRtcKeys(), yield* generateRtcKeys()];
      const connectionId = rtcConnectionId(ENVIRONMENT_ID);
      const profileFor = (keys: RtcKeys, environmentId = ENVIRONMENT_ID) =>
        new RtcConnectionProfile({
          connectionId,
          environmentId,
          label: "Desk",
          rtc: {
            nt: "https://ntfy.example.test",
            mailbox: `f10-in-test-${"M".repeat(22)}`,
            keys: keys.publicKeys,
            clientKid: keys.kid,
          },
        });
      const target = new RtcConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "Desk",
        connectionId,
      });
      const stale = catalogEntry(target, Option.some(profileFor(old)));
      const prepareWith = Effect.fnUntraced(function* (stored: RtcConnectionProfile) {
        const broker = yield* ConnectionResolver.ConnectionResolver.pipe(
          Effect.provide(
            yield* makeDependencies({
              rtcKeys: [[connectionId, replacement]],
              profiles: [stored],
            }),
          ),
        );
        return yield* broker.prepare(stale);
      });

      expect((yield* prepareWith(profileFor(replacement))).socketTransport).toBeDefined();
      // Keys no saved pairing of this environment has can't be used.
      for (const stored of [
        profileFor(old),
        profileFor(replacement, EnvironmentId.make("environment-2")),
      ]) {
        expect(yield* Effect.flip(prepareWith(stored))).toMatchObject({
          failureCause: "rtc_keys_missing",
        });
      }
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
      const storage = makeInMemoryStorage();
      const stored = storage.profiles;
      stored.set(connectionId, profileFor(replaced));
      const profiles = yield* ConnectionProfileStore.ConnectionProfileStore.pipe(
        Effect.provide(storage.makeLayer()),
      );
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

  it.effect("asks to pair a saved SSH environment again instead of connecting to it", () =>
    Effect.gen(function* () {
      const target = new SshConnectionTarget({
        environmentId: ENVIRONMENT_ID,
        label: "devbox",
        connectionId: "ssh-1",
      });
      const requests: string[] = [];
      const layerBroker = yield* makeDependencies({
        credentials: [["ssh-1", new BearerConnectionCredential({ token: "saved-token" })]],
        requests,
      });
      const broker = yield* ConnectionResolver.ConnectionResolver.pipe(Effect.provide(layerBroker));

      expect(yield* broker.prepare(catalogEntry(target)).pipe(Effect.flip)).toMatchObject({
        _tag: "ConnectionBlockedError",
        failureCause: "ssh_pair_again",
      });
      expect(requests).toEqual([]);
    }),
  );
});
