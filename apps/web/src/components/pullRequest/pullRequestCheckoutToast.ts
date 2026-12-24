import { resolvePullRequestCheckoutNotice } from "@t3tools/client-runtime/pull-request-checkout";
import type { ChangeRequestTerminology } from "@t3tools/client-runtime/source-control-clients";
import type { GitPreparePullRequestThreadResult } from "@t3tools/contracts";
import { type M } from "gt-react";

import { changeRequestTermKind } from "./changeRequestTerm";

/** The warning a prepared branch comes with, or null when there is nothing to warn about. */
export function pullRequestCheckoutWarningToast(
  prepared: GitPreparePullRequestThreadResult,
  terminology: ChangeRequestTerminology,
  m: M,
) {
  const notice = resolvePullRequestCheckoutNotice(prepared, changeRequestTermKind(terminology), m);
  if (notice === null) return null;
  return {
    type: "warning",
    ...notice,
    // It names a folder the user has to do something about, so it waits for them.
    ...(prepared.branchHeldByWorktree === undefined ? {} : { timeout: 0 }),
  } as const;
}
