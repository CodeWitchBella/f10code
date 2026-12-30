import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { vmAllowsLoad } from "@t3tools/shared/pageNetwork";
import { msg } from "gt-i18n";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { useIsHostThread, useVmAllowlist } from "../../state/orchestration.ts";
import type { MarkdownImagePolicy } from "./markdownDocument.ts";

/**
 * A VM thread's text loads images only from the hosts its network allowlist lets the VM itself
 * connect to: the address could carry what the agent read. Null, so no limit, for a host thread.
 */
export function useImagePolicy(threadRef: ScopedThreadRef): MarkdownImagePolicy | null {
  const onHost = useIsHostThread(threadRef);
  const allowlist = useVmAllowlist(threadRef);
  const guest = useGuestImagePolicy(allowlist);
  return onHost ? null : guest;
}

export function useGuestImagePolicy(
  allowlist: ReadonlyArray<string> | undefined,
): MarkdownImagePolicy {
  const m = useMessages();
  return useMemo(
    () => ({
      mayLoad: (url) => vmAllowsLoad(allowlist, url),
      blockedLabel: (url) => m(msg`${{ url }} (this site isn't allowed in this thread)`),
    }),
    [allowlist, m],
  );
}
