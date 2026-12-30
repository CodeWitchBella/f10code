import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import { DOWNLOADS_URL } from "@t3tools/shared/distribution";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import * as Atom from "effect/reactivity/Atom";
import * as Application from "expo-application";
import * as Updates from "expo-updates";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { isInstalledFromPlay } from "../../native/androidInstaller";
import { appAtomRegistry } from "../../state/atom-registry";
import { checkAtLaunchAndReturn } from "./app-updates";
import { type ApkRelease, neededApk } from "./needed-apk";
import { hasAppUpdateTracks, loadAppUpdateTrack } from "./update-track";

export const neededApkAtom = Atom.make<ApkRelease | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:needed-apk"),
);

const APK_CHECK_TIMEOUT_MS = 15_000;

async function fetchLatestApk(track: ReleaseTrack): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), APK_CHECK_TIMEOUT_MS);
  try {
    const folder = track === "nightly" ? "nightly" : "stable";
    const response = await fetch(`${DOWNLOADS_URL}/android/${folder}/latest.json`, {
      cache: "no-store",
      signal: controller.signal,
    });
    // The track has no APK yet.
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`The APK feed answered ${response.status}.`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Rejects when the feed can't be reached or read. Google Play forbids its apps to update themselves
 * from elsewhere, so there it never asks and `neededApkAtom` stays null.
 */
export async function checkForApk(): Promise<ApkRelease | null> {
  if (isInstalledFromPlay()) return null;
  const track = await loadAppUpdateTrack();
  const latest = await fetchLatestApk(track);
  const release =
    latest === null
      ? null
      : neededApk(latest, {
          versionCode: Application.nativeBuildVersion,
          runtimeVersion: Updates.runtimeVersion,
        });
  // The user can change the track while this waits; the check that follows that one answers.
  if ((await loadAppUpdateTrack()) === track) appAtomRegistry.set(neededApkAtom, release);
  return release;
}

/** Android's own installer takes over from the browser and checks the signature. */
export async function downloadApk(release: ApkRelease): Promise<boolean> {
  const opened = await tryOpenExternalUrl(release.url);
  if (!opened) {
    const m = await getMessages();
    Dialog.alert(m(msg("Could not open link")), release.url);
  }
  return opened;
}

export function installApkUpdateChecks(): () => void {
  if (!hasAppUpdateTracks()) return () => undefined;
  return checkAtLaunchAndReturn(() => void settlePromise(checkForApk));
}
