import type { ThreadId } from "@t3tools/contracts";
import { create } from "zustand";

/**
 * A server thread whose first turn will start a VM. Until then it has no guest, and its project
 * folder is not its workspace, so file pickers and search must not list the host's files for it.
 */
export const usePendingVmThreadStore = create<{ readonly threadId: ThreadId | null }>(() => ({
  threadId: null,
}));

export function setPendingVmThread(threadId: ThreadId, pending: boolean): void {
  const current = usePendingVmThreadStore.getState().threadId;
  if (pending) usePendingVmThreadStore.setState({ threadId });
  else if (current === threadId) usePendingVmThreadStore.setState({ threadId: null });
}
