import { nativeDeviceLoopbackAddress } from "@t3tools/shared/hostClassification";
import { msg, useMessages } from "gt-react-native";
import { createContext, use } from "react";

import * as Dialog from "../components/ui/Dialog";

/** Whether the files and pages below come from a thread on the host, or from none. */
export const HostFilesContext = createContext(true);

/** The allowlist of the VM thread that wrote what is below; undefined, so nothing, if unknown. */
export const VmAllowlistContext = createContext<ReadonlyArray<string> | undefined>(undefined);

/**
 * Stops a link that a VM thread wrote to a loopback address: its guest means its own ports, and
 * this device would open its own. Returns true, and says so, when it stopped one.
 */
export function useStopGuestLoopback(hostFiles?: boolean): (url: string) => boolean {
  const m = useMessages();
  const inherited = use(HostFilesContext);
  return (url) => {
    const address = (hostFiles ?? inherited) ? null : nativeDeviceLoopbackAddress(url);
    if (address === null) return false;
    Dialog.alert(
      m(msg("Could not open link")),
      m(msg`${{ address }} is inside this thread's VM, and can't be opened from here yet.`),
    );
    return true;
  };
}
