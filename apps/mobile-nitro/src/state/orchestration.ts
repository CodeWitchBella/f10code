import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import {
  sharesVmFolder,
  vmThreadAllowlist,
  vmThreadHasFiles,
} from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VmState } from "@t3tools/contracts/vm";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentShell } from "./environments.ts";
import { environmentThreadShells } from "./threads.ts";

/** Thread reads beyond the live projection: a work row's full output, as apps/mobile fetches it. */
export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

const runsOnHost = (thread: EnvironmentThreadShell | null) =>
  thread !== null && thread.isolation !== "vm";
const isVmThread = (thread: EnvironmentThreadShell | null) => thread?.isolation === "vm";

const NO_VM_STATE = Atom.make(AsyncResult.initial<VmState>());
const NO_THREAD = Atom.make<EnvironmentThreadShell | null>(null);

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

/** The hosts a VM thread's content may load from; undefined, so none, until the server has said. */
export function useVmAllowlist(threadRef: ScopedThreadRef) {
  const inVm = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef), isVmThread);
  return useAtomValue(
    inVm
      ? orchestrationEnvironment.vmState({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : NO_VM_STATE,
    vmThreadAllowlist,
  );
}

/** Whether a thread is known to run on the host, so that its text may load what it likes. */
export const useIsHostThread = (threadRef: ScopedThreadRef) =>
  useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef), runsOnHost);
