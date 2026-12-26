import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { sharesVmFolder } from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ThreadId, VmState } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentShell } from "./environments.ts";
import { environmentThreadShells } from "./threads.ts";

/** Thread reads beyond the live projection: a work row's full output, as apps/mobile fetches it. */
export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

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
