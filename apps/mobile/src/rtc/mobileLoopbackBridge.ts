import { AppState } from "react-native";

import { makeLoopbackBridge, type LoopbackBridge } from "./loopbackBridge";
import { nativeRtc } from "./nativeRtc";

let bridge: LoopbackBridge | null | undefined;

/**
 * This JS runtime's loopback bridge, when the native module is linked. One per runtime: each
 * `bridgeStart` from a new owner ends the requests of the previous one.
 */
export function mobileLoopbackBridge(): LoopbackBridge | undefined {
  if (bridge === undefined) {
    const rtc = nativeRtc();
    bridge =
      rtc === undefined
        ? null
        : makeLoopbackBridge(rtc, {
            current: () => AppState.currentState !== "background",
            subscribe: (listener) => {
              const subscription = AppState.addEventListener("change", (state) =>
                listener(state !== "background"),
              );
              return () => subscription.remove();
            },
          });
  }
  return bridge ?? undefined;
}

/** See `LoopbackBridge.renderUrl`; `src` unchanged without the bridge. */
export const loopbackRenderUrl = (src: string): string =>
  mobileLoopbackBridge()?.renderUrl(src) ?? src;
