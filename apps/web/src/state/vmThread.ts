import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { sharesVm, sharesVmFolder } from "@t3tools/client-runtime/vm-access";
import { type ScopedThreadRef, VM_WORKSPACE_PATH, vmThreadFolder } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { createContext, useContext } from "react";

import { environmentThreadShells } from "./threads";

const EMPTY_THREAD_SHELL_ATOM = Atom.make<EnvironmentThreadShell | null>(null).pipe(
  Atom.withLabel("web-vm-thread-shell:empty"),
);

const selectIsVmThread = (shell: EnvironmentThreadShell | null) => shell?.isolation === "vm";

/** The agent works in the thread's VM, so host-folder actions don't apply. Ignores streaming ticks. */
export function useIsVmThread(ref: ScopedThreadRef | null | undefined): boolean {
  return useAtomValue(
    ref == null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
    selectIsVmThread,
  );
}

const selectVmFolder = (shell: EnvironmentThreadShell | null) =>
  shell === null ? VM_WORKSPACE_PATH : vmThreadFolder(shell);

/** The guest folder a VM thread works in. */
export function useVmThreadFolder(ref: ScopedThreadRef | null | undefined): string {
  return useAtomValue(
    ref == null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
    selectVmFolder,
  );
}

function useSharing(
  ref: ScopedThreadRef | null | undefined,
  sharing: typeof sharesVmFolder,
): boolean {
  const thread = useAtomValue(
    ref == null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
  );
  return useAtomValue(
    environmentThreadShells.threadShellsAtom,
    (threads) => thread !== null && sharing(thread, threads),
  );
}

/** Whether other threads work in the thread's VM. */
export const useSharesVm = (ref: ScopedThreadRef | null | undefined) => useSharing(ref, sharesVm);

/** Whether other threads work in the VM thread's folder. */
export const useSharesVmFolder = (ref: ScopedThreadRef | null | undefined) =>
  useSharing(ref, sharesVmFolder);

/** Whether the chat around a component runs on the host, so its paths name host files. Null outside a chat. */
export const HostFilesContext = createContext<boolean | null>(null);

const selectRunsOnHost = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.isolation !== "vm";

/**
 * Whether `ref`'s paths may be given to a host API. The same path in a VM's guest is another file,
 * so a thread that can't be read, such as a draft, counts as a VM thread.
 */
export function useHostFiles(ref: ScopedThreadRef | null | undefined): boolean {
  const chat = useContext(HostFilesContext);
  const thread = useAtomValue(
    ref == null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
    selectRunsOnHost,
  );
  if (chat === false || thread === false) return false;
  return ref == null || thread === true || chat === true;
}
