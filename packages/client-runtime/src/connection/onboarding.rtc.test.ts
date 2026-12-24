import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { formatRtcPairingLink, parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import {
  compressPublicKey,
  decodeFrameBody,
  generateRtcKeys,
  openVerified,
  randomId,
  type RtcKeys,
  sealMessage,
} from "@t3tools/shared/rtc/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RpcHttp from "../rpc/http.ts";
import * as RtcClientKeyStore from "../rtc/keyStore.ts";
import { type RtcPeer, RtcPeerFactory } from "../rtc/peer.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  RtcConnectionProfile,
  RtcConnectionRegistration,
  rtcConnectionId,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget, ConnectionBlockedError, RtcConnectionTarget } from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import { connectionRoutes } from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const layerClientPresentation = Layer.succeed(
  ClientCapabilities.ClientPresentation,
  ClientCapabilities.ClientPresentation.of({
    metadata: {
      label: "T3 Code Test",
      deviceType: "desktop",
      os: "Test OS",
    },
  }),
);

/** The registry and onboarding over stores that keep nothing, with ntfy as the only HTTP host. */
function layerRtcOnboarding(
  ntfy: (url: URL, init: RequestInit) => Promise<Response>,
  checkCatalog: Persistence.ConnectionRegistrationStore["Service"]["checkWritable"],
) {
  const unused = Effect.die("unused");
  const dependencies = Layer.mergeAll(
    layerClientPresentation,
    RpcHttp.layerRemoteHttpClient(((input, init = {}) =>
      ntfy(new URL(String(input)), init)) satisfies typeof fetch),
    Layer.succeed(Persistence.ConnectionTargetStore, {
      list: Effect.succeed([]),
      listDisabled: Effect.succeed([]),
      listRemoved: unused,
      listPinned: Effect.succeed([]),
    }),
    Layer.succeed(Persistence.ConnectionRegistrationStore, {
      checkWritable: checkCatalog,
      register: () => Effect.void,
      setRoutes: () => unused,
      remove: () => unused,
      setEnabled: () => Effect.void,
      forgetRemoved: unused,
      setPinned: () => Effect.void,
    }),
    Layer.succeed(Persistence.EnvironmentCacheStore, {
      loadShell: () => unused,
      saveShell: () => unused,
      loadThread: () => unused,
      saveThread: () => unused,
      removeThread: () => unused,
      loadServerConfig: () => unused,
      saveServerConfig: () => unused,
      loadVcsRefs: () => unused,
      saveVcsRefs: () => unused,
      removeVcsRefs: () => unused,
      clearVcsRefs: () => unused,
      clear: () => unused,
    }),
    Layer.succeed(ConnectionProfileStore.ConnectionProfileStore, {
      get: () => unused,
      put: () => unused,
      remove: () => unused,
      update: () => unused,
    }),
    Layer.succeed(ConnectionCredentialStore.ConnectionCredentialStore, {
      get: () => Effect.succeedNone,
      put: () => Effect.void,
      remove: () => unused,
    }),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
    ),
    Layer.succeed(ConnectionDriver.ConnectionDriver, {
      connect: () => Effect.never,
      preflight: () => unused,
      checkHost: () => unused,
    }),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
    ),
  );
  return Onboarding.layer.pipe(
    Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
  );
}

const RTC_NTFY_URL = "https://ntfy.test";
const PAIRED_ENVIRONMENT_ID = EnvironmentId.make("environment-paired");
const PAIRED_PROFILE = new BearerConnectionProfile({
  connectionId: "bearer:environment-paired:https://remote.example.test",
  environmentId: PAIRED_ENVIRONMENT_ID,
  label: "Paired environment",
  httpBaseUrl: "https://remote.example.test/",
  wsBaseUrl: "wss://remote.example.test/",
});
const UNSUPPORTED_ERROR = new ConnectionBlockedError({
  reason: "unsupported",
  detail: "The saved server used an incompatible orchestration protocol.",
});

const registerSwitchedOffEnvironment = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const registration = new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: PAIRED_ENVIRONMENT_ID,
      connectionId: PAIRED_PROFILE.connectionId,
      label: "Old label",
    }),
    profile: new BearerConnectionProfile({ ...PAIRED_PROFILE, label: "Old label" }),
    credential: new BearerConnectionCredential({ token: "old-token" }),
  });
  yield* registry.register(registration);
  yield* registry.setEnabled(PAIRED_ENVIRONMENT_ID, false);
  yield* registry.setCompatibility(PAIRED_ENVIRONMENT_ID, UNSUPPORTED_ERROR);
  const entries = yield* SubscriptionRef.get(registry.entries);
  expect(entries.get(PAIRED_ENVIRONMENT_ID)).toEqual({
    target: registration.target,
    profile: Option.some(registration.profile),
    enabled: false,
    unsupportedReason: UNSUPPORTED_ERROR.message,
  });
  return entries;
});

describe("connection onboarding", () => {
  it.effect("re-pairs an encrypted route only after a verified pair answer", () => {
    const code = "ABCDEFGHJKMN";
    const pairingMailbox = `f10-in-px-${"P".repeat(22)}` as const;
    const newMailbox = `f10-in-px-${"N".repeat(22)}` as const;
    const state: { environment?: RtcKeys; refuse: boolean } = { refuse: true };
    const encoder = new TextEncoder();
    const line = (event: object) => encoder.encode(`${JSON.stringify(event)}\n`);
    const readers = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
    const offers: Array<Uint8Array> = [];
    let offered = () => {};
    const answer = (frame: Uint8Array) =>
      Effect.gen(function* () {
        const environment = state.environment!;
        const offer = yield* openVerified({
          frame,
          environmentId: PAIRED_ENVIRONMENT_ID,
          typ: "pair-offer",
          recipient: environment.kem,
          pairingCode: code,
        });
        const fields = {
          v: 1 as const,
          typ: "pair-answer" as const,
          env: PAIRED_ENVIRONMENT_ID,
          kid: environment.kid,
          iat: yield* Clock.currentTimeMillis,
          nonce: randomId(),
          re: offer.nonce,
          srv: { op: ORCHESTRATION_PROTOCOL_VERSION, sv: "0.0.0-test" },
        };
        const sealed = yield* sealMessage({
          payload: state.refuse
            ? { ...fields, sdp: "", error: "orchestration_protocol_incompatible" }
            : { ...fields, sdp: "v=0\r\n", keys: environment.publicKeys, mb: newMailbox },
          sender: environment,
          recipient: offer.keys,
          pairingCode: code,
        });
        readers.get(offer.reply)?.enqueue(
          line({
            id: randomId(),
            event: "message",
            topic: offer.reply,
            message: Base64Url.encode(sealed),
          }),
        );
      });
    const ntfy = async (url: URL, init: RequestInit) => {
      requests += 1;
      if (init.method === "POST") {
        const body =
          typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as never);
        offers.push(Option.getOrThrow(decodeFrameBody(body)));
        offered();
        return Response.json({});
      }
      const topics = url.pathname.split("/")[1]!.split(",");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            for (const topic of topics) readers.set(topic, controller);
            controller.enqueue(line({ id: "open", event: "open" }));
          },
        }),
      );
    };
    const channel = {
      readyState: "connecting",
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      send: () => {},
      close: () => {},
      addEventListener: () => {},
    };
    const peer: RtcPeer = {
      channel,
      httpChannel: () => ({ ...channel }),
      createOffer: async () => "v=0\r\n",
      acceptAnswer: async () => {
        channel.readyState = "open";
      },
      remoteCertificates: () => "unsupported",
      onFailed: () => {},
      path: async () => undefined,
      close: () => {},
    };
    let requests = 0;
    let broken: "catalog" | "keys" | undefined;
    const layerKeyStore = Layer.effect(
      RtcClientKeyStore.RtcClientKeyStore,
      Effect.map(RtcClientKeyStore.RtcClientKeyStore, (store) => ({
        ...store,
        put: (connectionId: string, keys: RtcKeys) =>
          broken === "keys"
            ? Effect.fail(new RtcClientKeyStore.RtcKeyStoreError({ operation: "put", cause: "x" }))
            : store.put(connectionId, keys),
      })),
    ).pipe(Layer.provide(RtcClientKeyStore.layerMemory()));
    return Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const keyStore = yield* RtcClientKeyStore.RtcClientKeyStore;
      // The environment answers each offer from its own fiber, on the test clock.
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.gen(function* () {
            yield* Effect.callback<void>((resume) => {
              if (offers.length > 0) return resume(Effect.void);
              offered = () => resume(Effect.void);
            });
            yield* answer(offers.shift()!).pipe(Effect.orDie);
          }),
        ),
      );
      const connectionId = rtcConnectionId(PAIRED_ENVIRONMENT_ID);
      const oldEnvironment = yield* generateRtcKeys();
      const oldClient = yield* generateRtcKeys();
      state.environment = yield* generateRtcKeys();
      yield* registerSwitchedOffEnvironment;
      const oldPins = {
        nt: RTC_NTFY_URL,
        mailbox: `f10-in-px-${"O".repeat(22)}`,
        keys: oldEnvironment.publicKeys,
        clientKid: oldClient.kid,
      } as const;
      yield* registry.register(
        new RtcConnectionRegistration({
          target: new RtcConnectionTarget({
            environmentId: PAIRED_ENVIRONMENT_ID,
            label: "Old label",
            connectionId,
          }),
          profile: new RtcConnectionProfile({
            connectionId,
            environmentId: PAIRED_ENVIRONMENT_ID,
            label: "Old label",
            rtc: oldPins,
          }),
        }),
      );
      yield* keyStore.put(connectionId, oldClient);
      const compressed = (key: string) => Option.getOrThrow(compressPublicKey(key));
      const pairingLink = Option.getOrThrow(
        formatRtcPairingLink("https://f10.test", {
          token: code,
          env: PAIRED_ENVIRONMENT_ID,
          sig: compressed(state.environment.publicKeys.sig),
          kem: compressed(state.environment.publicKeys.kem),
          nt: RTC_NTFY_URL,
          mb: pairingMailbox,
        }),
      );
      expect(parseRtcPairingLink(pairingLink)._tag).toBe("Valid");
      const savedRtcPins = Effect.map(SubscriptionRef.get(registry.entries), (entries) =>
        connectionRoutes(entries.get(PAIRED_ENVIRONMENT_ID)!).flatMap((route) =>
          Option.isSome(route.profile) && route.profile.value._tag === "RtcConnectionProfile"
            ? [route.profile.value.rtc]
            : [],
        ),
      );

      // Not confirmed: refused before anything reaches ntfy.
      const unconfirmed = yield* Effect.flip(onboarding.registerRtcPairing({ pairingLink }));
      expect(unconfirmed._tag).toBe("ConnectionBlockedError");
      expect(requests).toBe(0);

      // Neither does a device that couldn't save the pairing: the link stays unused.
      for (const [part, problem] of [
        ["catalog", "No keyring."],
        ["keys", "can't store its end-to-end encryption keys"],
      ] as const) {
        broken = part;
        const unsaved = yield* Effect.flip(
          onboarding.registerRtcPairing({ pairingLink, replaceRtcPairing: true }),
        );
        expect(unsaved.message).toContain(problem);
      }
      broken = undefined;
      expect(requests).toBe(0);

      // Confirmed, but the environment refuses: the old pairing stays as it was.
      yield* Effect.flip(onboarding.registerRtcPairing({ pairingLink, replaceRtcPairing: true }));
      expect(yield* savedRtcPins).toEqual([oldPins]);
      expect(Option.getOrThrow(yield* keyStore.get(connectionId)).kid).toBe(oldClient.kid);

      state.refuse = false;
      yield* onboarding.registerRtcPairing({ pairingLink, replaceRtcPairing: true });
      const [pins] = yield* savedRtcPins;
      const keys = Option.getOrThrow(yield* keyStore.get(connectionId));
      expect(pins).toEqual({
        nt: RTC_NTFY_URL,
        mailbox: newMailbox,
        keys: state.environment.publicKeys,
        clientKid: keys.kid,
      });
      expect(keys.kid).not.toBe(oldClient.kid);
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(PAIRED_ENVIRONMENT_ID)!;
      expect(connectionRoutes(entry).map((route) => route.target._tag)).toEqual([
        "BearerConnectionTarget",
        "RtcConnectionTarget",
      ]);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerRtcOnboarding(
            ntfy,
            Effect.suspend(() =>
              broken === "catalog"
                ? Effect.fail(
                    new Persistence.ConnectionPersistenceError({
                      operation: "register-connection",
                      message: "No keyring.",
                    }),
                  )
                : Effect.void,
            ),
          ),
          layerKeyStore,
          Layer.succeed(RtcPeerFactory, { create: () => peer }),
        ),
      ),
      Effect.scoped,
    );
  });
});
