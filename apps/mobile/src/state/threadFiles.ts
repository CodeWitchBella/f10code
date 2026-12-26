import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type ThreadId,
  VM_WORKSPACE_PATH,
  type VmState,
  vmThreadFolder,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { sharesVmFolder } from "@t3tools/client-runtime/vm-access";
import { AsyncResult, Atom } from "effect/reactivity";

import { orchestrationEnvironment } from "./orchestration";
import { environmentThreadShells } from "./threads";

const guestFolder = (thread: EnvironmentThreadShell | null) =>
  thread === null ? VM_WORKSPACE_PATH : vmThreadFolder(thread);

const runsOnHost = (thread: EnvironmentThreadShell | null) =>
  thread !== null && thread.isolation !== "vm";

const isVmThread = (thread: EnvironmentThreadShell | null) => thread?.isolation === "vm";

const NO_VM_STATE = Atom.make(AsyncResult.initial<VmState>());

/** Whether other threads work in the VM thread's folder. */
export function useSharesVmFolder(environmentId: EnvironmentId, threadId: ThreadId): boolean {
  const inVm = useAtomValue(
    environmentThreadShells.quietThreadShellAtom(scopeThreadRef(environmentId, threadId)),
    isVmThread,
  );
  return useAtomValue(
    inVm ? orchestrationEnvironment.vmState({ environmentId, input: { threadId } }) : NO_VM_STATE,
    sharesVmFolder,
  );
}

/**
 * Where a thread's links resolve. `hostFiles` says whether its paths may be given to a host API:
 * the same path in a VM's guest is another file, so a thread that can't be read counts as a VM's.
 */
export function useThreadLinkRoot(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  hostRoot: string | null | undefined,
) {
  const shellAtom = environmentThreadShells.threadShellAtom(
    scopeThreadRef(environmentId, threadId),
  );
  const hostFiles = useAtomValue(shellAtom, runsOnHost);
  const guestRoot = useAtomValue(shellAtom, guestFolder);
  return { hostFiles, guestRoot, workspaceRoot: hostFiles ? hostRoot : guestRoot };
}
