import { RtcClientKeyStore, RtcHttpBridge, RtcPeer } from "@t3tools/client-runtime/rtc";
import { RtcCrypto } from "@t3tools/shared/rtc/rtcCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AppState } from "react-native";

import { mobileLoopbackBridge } from "./mobileLoopbackBridge";
import { nativeRtc } from "./nativeRtc";
import { makeNativeRtcCrypto } from "./nativeRtcCrypto";
import { makeNativeRtcKeyStore } from "./nativeRtcKeyStore";
import * as NativeRtcPeer from "./nativeRtcPeer";

// iOS suspends a backgrounded app and fails its DTLS handshakes; "inactive" is only a transition.
const dialGate = RtcPeer.RtcDialGate.of({
  isForeground: () => AppState.currentState !== "background",
  onChange: (listener) => {
    const subscription = AppState.addEventListener("change", (state) => {
      listener(state !== "background");
    });
    return () => subscription.remove();
  },
});

/**
 * The peer factory, key store, crypto and loopback HTTP bridge over the F10Rtc native module. Without the module (a dev
 * client built before it, iOS for now) the services stay absent and RTC routes report unsupported.
 */
export const layer: Layer.Layer<never> = Layer.unwrap(
  Effect.sync(() => {
    const rtc = nativeRtc();
    if (rtc === undefined) return Layer.empty;
    const crypto = makeNativeRtcCrypto(rtc);
    const bridge = mobileLoopbackBridge();
    return Layer.mergeAll(
      NativeRtcPeer.layer(rtc),
      Layer.succeed(RtcClientKeyStore.RtcClientKeyStore, makeNativeRtcKeyStore(rtc, crypto)),
      Layer.succeed(RtcCrypto, crypto),
      Layer.succeed(RtcPeer.RtcDialGate, dialGate),
      bridge === undefined ? Layer.empty : Layer.succeed(RtcHttpBridge, bridge.service),
    );
  }),
);
