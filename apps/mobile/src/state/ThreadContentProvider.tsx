import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ReactNode } from "react";

import { HostFilesContext, VmAllowlistContext } from "../lib/guestLoopback";
import { useVmAllowlist } from "./threadFiles";

/** Says whose files and network limits hold for what a thread wrote, shown outside its feed. */
export function ThreadContentProvider(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly hostFiles: boolean;
  readonly children: ReactNode;
}) {
  return (
    <HostFilesContext value={props.hostFiles}>
      <VmAllowlistContext value={useVmAllowlist(props.threadRef)}>
        {props.children}
      </VmAllowlistContext>
    </HostFilesContext>
  );
}
