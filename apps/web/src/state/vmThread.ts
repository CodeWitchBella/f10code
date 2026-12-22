import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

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
