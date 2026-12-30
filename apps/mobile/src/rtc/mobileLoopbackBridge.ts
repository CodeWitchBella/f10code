import { AppState } from "react-native";

import { refuseExternalUrls } from "../lib/openExternalUrl";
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
    if (bridge !== null) refuseExternalUrls(bridge.isBridgeUrl);
  }
  return bridge ?? undefined;
}

/**
 * See `LoopbackBridge.renderUrl`; `src` unchanged without the bridge, or when no grant can be
 * registered (then the page loads as an environment document: sandboxed without scripts).
 */
export const loopbackRenderUrl = (src: string, vmPage = false): string => {
  try {
    return mobileLoopbackBridge()?.renderUrl(src, vmPage) ?? src;
  } catch {
    return src;
  }
};
