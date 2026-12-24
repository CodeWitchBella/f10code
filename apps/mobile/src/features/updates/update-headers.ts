import type { ReleaseTrack } from "@t3tools/shared/cliRelease";

/**
 * What the app sends when it asks for updates. Setting Expo's own headers keeps its random ID for
 * this installation, the text of the last crash and which updates crashed from being sent. An
 * override replaces all headers, and an update launches only under those it was downloaded with,
 * so a change here strands every downloaded update.
 */
export const updateRequestHeaders = (track: ReleaseTrack): Record<string, string> => ({
  "expo-channel-name": track === "nightly" ? "nightly" : "stable",
  "EAS-Client-ID": "none",
  "Expo-Fatal-Error": "none",
  "Expo-Recent-Failed-Update-IDs": "none",
});
