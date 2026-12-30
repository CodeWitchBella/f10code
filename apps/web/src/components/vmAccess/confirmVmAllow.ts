import type { VmAllowQuestion } from "@t3tools/client-runtime/vm-access";

import { ensureLocalApi } from "../../localApi";

/**
 * Asks before a VM may send anything to the hosts. Always ask where a page the agent made is near:
 * it sets its own height, so it can move a button under the user's pointer.
 */
export const confirmVmAllow = ({ title, message }: VmAllowQuestion) =>
  ensureLocalApi().dialogs.confirm(`${title}\n${message}`, { afterClicks: true });
