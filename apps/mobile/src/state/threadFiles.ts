import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ThreadId, VM_WORKSPACE_PATH } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";

import { environmentThreadShells } from "./threads";

const runsOnHost = (thread: EnvironmentThreadShell | null) =>
  thread !== null && thread.isolation !== "vm";

/**
 * Where a thread's links resolve. `hostFiles` says whether its paths may be given to a host API:
 * the same path in a VM's guest is another file, so a thread that can't be read counts as a VM's.
 */
export function useThreadLinkRoot(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  hostRoot: string | null | undefined,
) {
  const hostFiles = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
    runsOnHost,
  );
  return { hostFiles, workspaceRoot: hostFiles ? hostRoot : VM_WORKSPACE_PATH };
}
