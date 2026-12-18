import type { F10Rtc } from "@t3tools/mobile-f10-rtc-native";
import { NitroModules } from "react-native-nitro-modules";

let loaded: F10Rtc | null | undefined;

/** The native RTC module, when this build links it (dev clients built before it, iOS for now don't). */
export function nativeRtc(): F10Rtc | undefined {
  if (loaded === undefined) {
    try {
      const rtc = NitroModules.hasHybridObject("F10Rtc")
        ? NitroModules.createHybridObject<F10Rtc>("F10Rtc")
        : undefined;
      loaded = rtc?.supported === true ? rtc : null;
    } catch {
      loaded = null;
    }
  }
  return loaded ?? undefined;
}
