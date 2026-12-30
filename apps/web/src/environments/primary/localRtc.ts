import { appendClientAnalyticsParams } from "@t3tools/client-runtime/authorization";
import {
  appendOrchestrationProtocol,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { translatableDetail } from "@t3tools/client-runtime/errors";
import { localSignaling, pairLocal, RtcClientKeyStore, RtcPeer } from "@t3tools/client-runtime/rtc";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts/ipc";
import { RtcEnvironmentPins } from "@t3tools/contracts/rtc";
import { generateRtcKeys } from "@t3tools/shared/rtc/protocol";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { getMessages, msg } from "gt-react";

import { defaultDeviceLabel } from "../../connection/clientMetadata";
import * as RtcKeyStore from "../../rtc/rtcKeyStore";

/**
 * Under f10-gateway the desktop window reaches its own backend only over RTC, signaled through the
 * desktop app (design §8). Its keys live in the RTC key store; the pins are public.
 */
const KEY_STORE_ID = "desktop-local:primary";
const PINS_STORAGE_KEY = "f10:desktop-local-rtc";
const PAIRED_AT_STORAGE_KEY = "f10:desktop-local-rtc-paired-at";
const HOLD_STORAGE_KEY = "f10:desktop-local-rtc-hold";
/** A revoke this soon after pairing stops the automatic re-pair, so a revoke loop can't reload forever. */
const LOCAL_RTC_REPAIR_GUARD_MS = 60_000;

const StoredLocalRtc = Schema.Struct({
  environmentId: EnvironmentId,
  pins: RtcEnvironmentPins,
});
type StoredLocalRtc = typeof StoredLocalRtc.Type;
const decodeStored = Schema.decodeUnknownOption(Schema.fromJsonString(StoredLocalRtc));
const encodeStored = Schema.encodeSync(Schema.fromJsonString(StoredLocalRtc));

type LocalRtcBridge = Required<Pick<DesktopBridge, "rtcLocalSignal" | "rtcLocalBootstrap">>;

export interface DesktopGatewayPrimary {
  readonly entry: DesktopEnvironmentBootstrap;
  readonly bridge: LocalRtcBridge;
}

/** Only the desktop app's own entry selects the local transport, never a link or saved route. */
export function readDesktopGatewayPrimary(): DesktopGatewayPrimary | null {
  const bridge = window.desktopBridge;
  if (bridge?.rtcLocalSignal === undefined || bridge.rtcLocalBootstrap === undefined) return null;
  const entry = bridge
    .getLocalEnvironmentBootstraps()
    .find((candidate) => candidate.id === PRIMARY_LOCAL_ENVIRONMENT_ID);
  if (entry?.rtcLocal !== true) return null;
  return {
    entry,
    bridge: { rtcLocalSignal: bridge.rtcLocalSignal, rtcLocalBootstrap: bridge.rtcLocalBootstrap },
  };
}

/** The window's own environment under the gateway: `gateway` routes access to f10-auth. */
export const desktopGatewayPrimaryTarget = (input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}) => new PrimaryConnectionTarget({ ...input, gateway: true });

export function readStoredLocalRtc(): StoredLocalRtc | null {
  try {
    const raw = window.localStorage.getItem(PINS_STORAGE_KEY);
    return raw === null ? null : Option.getOrNull(decodeStored(raw));
  } catch {
    return null;
  }
}

const notPaired = () =>
  new ConnectionBlockedError({
    reason: "authentication",
    ...translatableDetail(msg("This desktop window is not paired with its environment.")),
  });

export const localRtcCredentials = Effect.gen(function* () {
  const stored = readStoredLocalRtc();
  if (stored === null) return yield* notPaired();
  const keyStore = yield* RtcClientKeyStore.RtcClientKeyStore;
  const keys = yield* keyStore.get(KEY_STORE_ID).pipe(
    Effect.mapError(
      (cause) =>
        new ConnectionTransientError({
          reason: "remote-unavailable",
          ...translatableDetail(
            msg`Could not read this window's keys: ${{ cause: String(cause) }}`,
          ),
        }),
    ),
  );
  if (Option.isNone(keys)) return yield* notPaired();
  return { pins: stored.pins, keys: keys.value };
}).pipe(Effect.provide(RtcKeyStore.layer));

export const makeLocalSignaling = (bridge: LocalRtcBridge) =>
  localSignaling((topic, body) => bridge.rtcLocalSignal(topic, body));

export type LocalRtcBootstrapResult =
  | { readonly _tag: "Paired" }
  | { readonly _tag: "Refused"; readonly message: string };

/** Pairs this window once; the gateway refuses while any device other than a desktop is live. */
export const bootstrapLocalRtc = Effect.fn("web.localRtc.bootstrap")(function* (
  primary: DesktopGatewayPrimary,
) {
  const m = yield* Effect.promise(getMessages);
  const keyStore = yield* RtcClientKeyStore.RtcClientKeyStore;
  const canStore = yield* RtcClientKeyStore.checkWritable(keyStore, yield* generateRtcKeys()).pipe(
    Effect.tapError((error) => Effect.logWarning("Can't store this window's keys.", { error })),
    Effect.isSuccess,
  );
  if (!canStore) {
    return {
      _tag: "Refused",
      message: m(
        msg(
          "This window can't store its encryption keys, so it did not pair with its environment. Another copy of the app may still be running, or the disk may be full: close other copies and free up space, then reopen the app.",
        ),
      ),
    } satisfies LocalRtcBootstrapResult;
  }
  const result = yield* Effect.promise(() => primary.bridge.rtcLocalBootstrap());
  if (result._tag === "Refused") {
    return {
      _tag: "Refused",
      message:
        result.error === "devices_exist"
          ? m(
              msg(
                "This window was removed from Sharing & access. It pairs again only while every paired device is a desktop: revoke the others from another device, or on the host with f10-gateway revoke, then reopen F10 Code.",
              ),
            )
          : result.error === "node_crash_loop"
            ? m(
                msg(
                  "The local environment keeps crashing while it starts. The startup error window shows its output, and server-child.log in the app's logs folder has all of it. Quit and reopen F10 Code; if it happens again, report it with that log.",
                ),
              )
            : result.error === "start_failed"
              ? m(
                  msg(
                    "The local environment could not start. The startup error window says why, and server-child.log in the app's logs folder has its output. Quit and reopen F10 Code; if it happens again, report it with that log.",
                  ),
                )
              : result.error === "state_unsaved"
                ? m(
                    msg(
                      "The local environment could not save this window's access. Its disk may be full: free up space, then reopen F10 Code.",
                    ),
                  )
                : m(msg("The local environment is still starting. Try again in a moment.")),
    } satisfies LocalRtcBootstrapResult;
  }
  const peerConnection = RtcPeer.w3cPeerConnection();
  if (Option.isNone(peerConnection)) {
    return {
      _tag: "Refused",
      message: m(msg("This window cannot use WebRTC, which it needs to reach its environment.")),
    } satisfies LocalRtcBootstrapResult;
  }
  // Lazy: platform.ts imports this module, and only the desktop's gateway mode needs it.
  const { currentClientMetadata } = yield* Effect.promise(
    () => import("../../connection/platform"),
  );
  const metadata = currentClientMetadata();
  const socketUrl = new URL("wss://rtc.invalid/ws");
  yield* appendClientAnalyticsParams(socketUrl, metadata);
  const paired = yield* pairLocal({
    link: result.link,
    signaling: makeLocalSignaling(primary.bridge),
    query: new URL(appendOrchestrationProtocol(socketUrl.toString(), { http: false })).search.slice(
      1,
    ),
    label: defaultDeviceLabel(metadata),
  }).pipe(
    Effect.provide(
      Layer.merge(RtcPeer.layerW3c(peerConnection.value, { dtls13: true }), FetchHttpClient.layer),
    ),
  );
  yield* keyStore.put(KEY_STORE_ID, paired.keys);
  const pairedAt = yield* Clock.currentTimeMillis;
  yield* Effect.sync(() => {
    window.localStorage.setItem(
      PINS_STORAGE_KEY,
      encodeStored({ environmentId: paired.environmentId, pins: paired.pins }),
    );
    window.localStorage.setItem(PAIRED_AT_STORAGE_KEY, String(pairedAt));
  });
  return { _tag: "Paired" } satisfies LocalRtcBootstrapResult;
}, Effect.provide(RtcKeyStore.layer));

const forgetLocalRtc = Effect.gen(function* () {
  yield* Effect.sync(() => {
    try {
      window.localStorage.removeItem(PINS_STORAGE_KEY);
    } catch {}
  });
  const keyStore = yield* RtcClientKeyStore.RtcClientKeyStore;
  yield* keyStore.remove(KEY_STORE_ID).pipe(Effect.ignore);
}).pipe(Effect.provide(RtcKeyStore.layer));

/** Called on a revoke, before the reload: a revoke right after pairing holds the next automatic one. */
function noteLocalRtcRevoked(now = Date.now()): void {
  try {
    const pairedAt = Number(window.localStorage.getItem(PAIRED_AT_STORAGE_KEY) ?? Number.NaN);
    if (now - pairedAt < LOCAL_RTC_REPAIR_GUARD_MS) {
      window.localStorage.setItem(HOLD_STORAGE_KEY, "1");
    }
  } catch {}
}

/** The primary broker's dial errors: revoked in Sharing & access drops the dead keys and reloads,
 * so the auth gate pairs again, or says why not. */
export function onLocalRtcDialError(error: {
  readonly reason: string;
  readonly refusal?: string | undefined;
}): void {
  if (error.reason !== "refused" || error.refusal !== "revoked") return;
  noteLocalRtcRevoked();
  void Effect.runPromise(forgetLocalRtc)
    .catch(() => undefined)
    .finally(() => window.location.reload());
}

let heldThisLoad: boolean | undefined;

/**
 * True for the whole page load after a held revoke: the auth gate runs more than once per load, and
 * only the user's reload may pair again.
 */
export function takeLocalRtcHold(): boolean {
  if (heldThisLoad !== undefined) return heldThisLoad;
  try {
    heldThisLoad = window.localStorage.getItem(HOLD_STORAGE_KEY) !== null;
    window.localStorage.removeItem(HOLD_STORAGE_KEY);
  } catch {
    heldThisLoad = false;
  }
  return heldThisLoad;
}

export function __resetLocalRtcHoldForTests() {
  heldThisLoad = undefined;
}
