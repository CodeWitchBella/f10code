import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
  type ExecutionEnvironmentCapabilities,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  cliReleaseChannelOf,
  newerFeedRelease,
  serverUpdateFeedUrl,
} from "@t3tools/shared/cliRelease";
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

export async function findEnvironmentUpdate(currentVersion: string, signal: AbortSignal) {
  const response = await fetch(serverUpdateFeedUrl(currentVersion), { signal });
  if (!response.ok && response.status !== 404) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  const version = response.ok ? newerFeedRelease(currentVersion, await response.text()) : undefined;
  if (version === undefined) {
    const channel = cliReleaseChannelOf(currentVersion);
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  }
  return version;
}
