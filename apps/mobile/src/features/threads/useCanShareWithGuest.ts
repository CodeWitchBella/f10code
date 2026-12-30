import { useAtomValue } from "@effect/atom-react";
import { canShareWithGuest, guestSharingPaused } from "@t3tools/client-runtime/state/guest-share";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";

/**
 * Whether this environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 */
export function useCanShareWithGuest(environmentId: EnvironmentId | null): boolean {
  const permitted = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  return useAtomValue(environmentServerConfigsAtom, (configs) =>
    canShareWithGuest(permitted, environmentId === null ? undefined : configs.get(environmentId)),
  );
}

/** Guest links are off in Labs: guests stay, but see nothing meanwhile. */
export const useGuestSharingPaused = (environmentId: EnvironmentId): boolean =>
  useAtomValue(environmentServerConfigsAtom, (configs) =>
    guestSharingPaused(configs.get(environmentId)),
  );
