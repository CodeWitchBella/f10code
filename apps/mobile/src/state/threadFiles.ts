import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { VM_WORKSPACE_PATH, type VmState, vmThreadFolder } from "@t3tools/contracts/vm";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  sharesVmFolder,
  vmThreadAllowlist,
  vmThreadHasFiles,
} from "@t3tools/client-runtime/vm-access";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { orchestrationEnvironment } from "./orchestration";
import { environmentThreadShells } from "./threads";

const guestFolder = (thread: EnvironmentThreadShell | null) =>
  thread === null ? VM_WORKSPACE_PATH : vmThreadFolder(thread);

const runsOnHost = (thread: EnvironmentThreadShell | null) =>
  thread !== null && thread.isolation !== "vm";

const isVmThread = (thread: EnvironmentThreadShell | null) => thread?.isolation === "vm";

const NO_VM_STATE = Atom.make(AsyncResult.initial<VmState>());
const NO_THREAD = Atom.make<EnvironmentThreadShell | null>(null);

export function useIsVmThread(threadRef: ScopedThreadRef | null): boolean {
  return useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadShells.quietThreadShellAtom(threadRef),
    isVmThread,
  );
}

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
 * Whether a VM thread has files to show; undefined until the server has said. Threads on the host,
 * and no thread, always count as having them.
 */
export function useVmThreadHasFiles(threadRef: ScopedThreadRef | null): boolean | undefined {
  const inVm = useAtomValue(
    threadRef === null ? NO_THREAD : environmentThreadShells.quietThreadShellAtom(threadRef),
    isVmThread,
  );
  const hasFiles = useAtomValue(
    inVm && threadRef !== null
      ? orchestrationEnvironment.vmState({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : NO_VM_STATE,
    vmThreadHasFiles,
  );
  return !inVm || hasFiles;
}

const isStopped = (state: AsyncResult.AsyncResult<VmState, unknown>) => {
  const vm = AsyncResult.getOrElse(state, () => null);
  return vm?.status === "stopped" && vm.hibernated !== true;
};

/** Whether the VM of a VM thread is stopped, so that its files can't be read. Null asks nothing. */
export function useVmStopped(
  environmentId: EnvironmentId | null,
  vmThreadId: ThreadId | null,
): boolean {
  return useAtomValue(
    environmentId !== null && vmThreadId !== null
      ? orchestrationEnvironment.vmState({ environmentId, input: { threadId: vmThreadId } })
      : NO_VM_STATE,
    isStopped,
  );
}

/** The hosts a VM thread's content may load from; undefined, so none, until the server has said. */
export function useVmAllowlist(threadRef: ScopedThreadRef | null) {
  return useAtomValue(
    useIsVmThread(threadRef) && threadRef !== null
      ? orchestrationEnvironment.vmState({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : NO_VM_STATE,
    vmThreadAllowlist,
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
  const allowlist = useVmAllowlist(scopeThreadRef(environmentId, threadId));
  return { hostFiles, guestRoot, workspaceRoot: hostFiles ? hostRoot : guestRoot, allowlist };
}
