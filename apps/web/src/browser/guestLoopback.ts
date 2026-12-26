import type { ScopedThreadRef } from "@t3tools/contracts";
import { deviceLoopbackAddress } from "@t3tools/shared/hostClassification";
import { msg, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { useHostFiles } from "~/state/vmThread";

/**
 * What to call the address when a URL that a VM's guest wrote leads to this browser's computer or
 * doesn't parse; else null.
 */
export const guestLoopbackAddress = (url: string) =>
  // The desktop app's own scheme gives `//host` no web host; the app opens those with https.
  deviceLoopbackAddress(
    url,
    /^https?:/u.test(document.baseURI) ? document.baseURI : "https://app.invalid",
  );

/** Says why a VM thread's `address`, from `guestLoopbackAddress`, can't be opened. */
export const guestLoopbackMessage = (address: string) =>
  msg`${{ address }} is inside this thread's VM, and can't be opened from here yet.`;

/**
 * Stops a link that a VM thread wrote to a loopback address: its guest means its own ports, and
 * this browser would open its computer's. Returns true, and says so, when it stopped one.
 */
export function useStopGuestLoopback(threadRef?: ScopedThreadRef | null) {
  const hostFiles = useHostFiles(threadRef);
  const m = useMessages();
  return (url: string, event?: { preventDefault: () => void; stopPropagation: () => void }) => {
    const address = hostFiles ? null : guestLoopbackAddress(url);
    if (address === null) return false;
    event?.preventDefault();
    event?.stopPropagation();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Unable to open in browser")),
        description: m(guestLoopbackMessage(address)),
      }),
    );
    return true;
  };
}
