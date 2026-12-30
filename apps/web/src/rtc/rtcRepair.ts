import {
  type ConnectionCatalogEntry,
  connectionRoutes,
  isRetiredConnectionFailure,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Option from "effect/Option";

const DEFAULT_SSH_PORT = 22;

/** Retrying can't help: this device was removed, or was saved with a retired route. */
export const needsNewPairing = (state: SupervisorConnectionState) =>
  state.lastFailure?.failureCause === "rtc_revoked" ||
  isRetiredConnectionFailure(state.lastFailure?.failureCause);

/** The host an environment was reached through while F10 still used SSH tunnels. */
export function savedSshTarget(saved: ConnectionCatalogEntry) {
  for (const { profile } of connectionRoutes(saved)) {
    if (Option.isSome(profile) && profile.value._tag === "SshConnectionProfile") {
      return profile.value.target;
    }
  }
  return null;
}

/** The environment still saved with an SSH tunnel to `target`, which pairs again instead. */
export const findSavedSshTunnel = <Environment extends { readonly entry: ConnectionCatalogEntry }>(
  environments: ReadonlyArray<Environment>,
  target: DesktopSshEnvironmentTarget,
) =>
  environments.find(({ entry }) => {
    const saved = savedSshTarget(entry);
    return (
      saved !== null &&
      saved.alias === target.alias &&
      (target.username ?? saved.username) === saved.username &&
      (target.port ?? saved.port) === saved.port
    );
  });

/** The same for a host added under another name than it was saved with, by where both lead. */
export async function findSavedSshTunnelByAddress<
  Environment extends { readonly entry: ConnectionCatalogEntry },
>(
  environments: ReadonlyArray<Environment>,
  target: DesktopSshEnvironmentTarget,
  resolve: (alias: string) => Promise<DesktopSshEnvironmentTarget>,
) {
  if (!environments.some(({ entry }) => savedSshTarget(entry) !== null)) return undefined;
  const resolved = await resolve(target.alias).catch(() => null);
  if (resolved === null) return undefined;
  const username = target.username ?? resolved.username;
  const port = target.port ?? resolved.port ?? DEFAULT_SSH_PORT;
  return environments.find(({ entry }) => {
    const saved = savedSshTarget(entry);
    return (
      saved !== null &&
      saved.hostname === resolved.hostname &&
      (saved.username ?? username) === (username ?? saved.username) &&
      (saved.port ?? DEFAULT_SSH_PORT) === port
    );
  });
}

/**
 * The name of a saved environment that already has an encrypted route: pairing it again from a
 * new link replaces that route's pins and keys, so the user confirms first. Null otherwise.
 */
export function savedEncryptedPairingLabel(saved: ConnectionCatalogEntry | undefined) {
  if (saved === undefined) return null;
  return connectionRoutes(saved).some((route) => route.target._tag === "RtcConnectionTarget")
    ? saved.target.label
    : null;
}
