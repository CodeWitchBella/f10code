import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type {
  ExecutionEnvironmentCapabilities,
  ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import { newerFeedRelease, releaseTrackOf, serverUpdateFeedUrl } from "@t3tools/shared/cliRelease";
import { getMessages, msg } from "gt-react-native";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export function canUpdateEnvironmentProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

/** What a server reports of its install. */
export type InstalledServer = Pick<
  ExecutionEnvironmentDescriptor,
  "serverVersion" | "releaseTrack" | "platform"
> & { readonly capabilities: Pick<ExecutionEnvironmentCapabilities, "serverInstallation"> };

export async function findEnvironmentUpdate(
  { serverVersion, releaseTrack, platform, capabilities }: InstalledServer,
  signal: AbortSignal,
) {
  const track = releaseTrackOf(serverVersion, releaseTrack);
  const flatpakArch =
    capabilities.serverInstallation?.kind === "flatpak" ? platform.arch : undefined;
  const response = await fetch(serverUpdateFeedUrl(track, flatpakArch), { signal });
  if (response.status === 404 && flatpakArch !== undefined) return null;
  if (!response.ok && response.status !== 404) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  const version = response.ok ? newerFeedRelease(serverVersion, await response.text()) : undefined;
  if (version === undefined) {
    const channel = track === "nightly" ? "nightly" : "stable";
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  }
  return version;
}
