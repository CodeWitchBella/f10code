import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  sharesVmFolder,
  vmThreadAllowlist,
  vmThreadHasFiles,
} from "@t3tools/client-runtime/vm-access";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { VM_WORKSPACE_PATH, vmThreadFolder } from "@t3tools/contracts/vm";
import { vmAllowsLoad } from "@t3tools/shared/pageNetwork";
import { parseUrl } from "@t3tools/shared/url";
import * as Atom from "effect/reactivity/Atom";
import { createContext, useContext } from "react";

import { orchestrationEnvironment } from "./orchestration";
import { useEnvironmentQuerySelector } from "./query";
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

/** A thread that starts in a VM with its first message. Until then it has no browser of its own. */
export const isUnstartedThread = (shell: EnvironmentThreadShell | null) =>
  shell === null ||
  (shell.isolation !== "vm" && shell.latestRun === null && shell.visibleItemCount === 0);

/** `isUnstartedThread` of `ref`. */
export function useIsUnstartedThread(ref: ScopedThreadRef | null | undefined): boolean {
  return useAtomValue(
    ref == null ? EMPTY_THREAD_SHELL_ATOM : environmentThreadShells.quietThreadShellAtom(ref),
    isUnstartedThread,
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

/** Whether other threads work in the VM thread's folder. */
export function useSharesVmFolder(ref: ScopedThreadRef | null | undefined): boolean {
  const vmState =
    useIsVmThread(ref) && ref != null
      ? orchestrationEnvironment.vmState({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        })
      : null;
  return useEnvironmentQuerySelector(vmState, sharesVmFolder);
}

/** Whether a VM thread has files to show. Undefined until the server has said, and for others. */
export function useVmThreadHasFiles(ref: ScopedThreadRef | null | undefined): boolean | undefined {
  const vmState =
    useIsVmThread(ref) && ref != null
      ? orchestrationEnvironment.vmState({
          environmentId: ref.environmentId,
          input: { threadId: ref.threadId },
        })
      : null;
  return useEnvironmentQuerySelector(vmState, vmThreadHasFiles);
}

/** Whether the chat around a component runs on the host, so its paths name host files. Null outside a chat. */
export const HostFilesContext = createContext<boolean | null>(null);

const selectRunsOnHost = (shell: EnvironmentThreadShell | null) =>
  shell === null ? null : shell.isolation !== "vm";

/**
 * Whether `ref`'s paths may be given to a host API. The same path in a VM's guest is another file,
 * so a thread that can't be read, such as a draft, counts as a VM thread. With no thread and no chat
 * around, as in Settings or a project's own files, they are the host's: a new view of what an agent
 * wrote has to give its thread.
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

/** The thread that wrote what is around a component, for parts that aren't given it. */
export const ContentThreadContext = createContext<ScopedThreadRef | null>(null);

/**
 * Whether the app may load a URL that `ref`'s agent wrote, with nobody clicking it. In a VM thread
 * only from a host that the thread's allowlist lets the VM itself connect to: the address could
 * carry what the agent read. One that can't be told, such as a linked environment's, loads nothing.
 */
export function useMayLoad(ref: ScopedThreadRef | null | undefined): (url: string) => boolean {
  const hostFiles = useHostFiles(ref);
  const around = useContext(ContentThreadContext);
  const thread = hostFiles ? null : (ref ?? around);
  const allowlist = useEnvironmentQuerySelector(
    useIsVmThread(thread) && thread !== null
      ? orchestrationEnvironment.vmState({
          environmentId: thread.environmentId,
          input: { threadId: thread.threadId },
        })
      : null,
    vmThreadAllowlist,
  );
  return (url) => {
    // An embedded image's address can be megabytes long.
    if (/^(?:data|blob):/iu.test(url)) return true;
    const target = parseUrl(url, documentBase());
    // The app's own address would answer with the user's rights. By host, since a page on https
    // loads an http image over https.
    if (target?.host === window.location.host && /^https?:$/u.test(target.protocol)) return false;
    return hostFiles || vmAllowsLoad(allowlist, target?.href ?? "");
  };
}

/** The desktop app's own scheme gives `//host` no web host; the app opens those with https. */
export const documentBase = () =>
  /^https?:/u.test(document.baseURI) ? document.baseURI : "https://app.invalid";
