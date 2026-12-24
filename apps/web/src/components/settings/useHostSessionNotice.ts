import type { HostSessionOutcome } from "@t3tools/client-runtime/connection";
import { useGT } from "gt-react";

import { stackedThreadToast, toastManager } from "../ui/toast";

/** Says so when a removed environment or route may still have this device's session. */
export function useHostSessionNotice() {
  const gt = useGT();
  return (environment: string, session: HostSessionOutcome) => {
    if (session !== "left") return;
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`${{ environment }} may still list this device`,
        description: gt`It was removed here, but its session on ${{ environment }} could not be ended. It ends by itself after 30 days without use. To end it now, remove this device there, in Settings → Sharing & access.`,
      }),
    );
  };
}
