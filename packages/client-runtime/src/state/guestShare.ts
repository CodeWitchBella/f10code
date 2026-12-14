import type { ServerConfig } from "@t3tools/contracts";

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
      }
    | undefined,
) {
  return permitted && config?.settings.guestSharingEnabled === true;
}
