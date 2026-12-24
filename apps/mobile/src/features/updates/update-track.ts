import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import Constants from "expo-constants";
import { Platform } from "react-native";

import type { Preferences } from "../../persistence/mobile-preferences";
import { isAppUpdateCheckAvailable } from "./app-updates";

/** Only the released Android app has Stable and Nightly, and APKs to download. */
export const hasAppUpdateTracks = (): boolean =>
  Platform.OS === "android" &&
  Constants.expoConfig?.extra?.appVariant === "production" &&
  isAppUpdateCheckAvailable();

export const appUpdateTrackFrom = (preferences: Preferences | undefined): ReleaseTrack =>
  preferences?.appUpdateTrack ?? "latest";

export async function loadAppUpdateTrack(): Promise<ReleaseTrack> {
  const { loadPreferences } = await import("../../persistence/imperative");
  return appUpdateTrackFrom(await loadPreferences());
}
