import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  ThreadVmRunActiveError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../../i18n/messages";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { stackedThreadToast, toastManager } from "../ui/toast";

const isThreadVmRunActiveError = Schema.is(ThreadVmRunActiveError);

export function readCanDeleteThreadVm(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(orchestrationEnvironment.deleteVm.permissionAtom(environmentId));
}

export function readCanStopThreadVm(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(orchestrationEnvironment.stopVm.permissionAtom(environmentId));
}

/**
 * Stop VM from every thread menu: ends what runs in the VM, or what a hibernated one saved, and
 * keeps its disk. A hibernated VM's way back to a plain stopped one short of Delete VM.
 */
export async function confirmAndStopThreadVm(threadRef: ScopedThreadRef, title: string) {
  const api = readLocalApi();
  if (!api) return;
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(
      [
        m(msg`Stop the VM of "${{ title }}"?`),
        m(
          msg(
            "Everything running in the VM ends, including what a hibernated VM saved. Its disk and the conversation stay, and the next turn or terminal starts it again.",
          ),
        ),
      ].join("\n"),
      { variant: "destructive" },
    ),
  );
  if (confirmed._tag === "Failure" || !confirmed.value) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.stopVm,
    { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not stop the VM")),
        description: isThreadVmRunActiveError(error)
          ? m(msg("The agent is working in this VM. Stop the turn, then stop the VM."))
          : (thrownErrorMessage(error, m) ?? m(msg("An error occurred."))),
      }),
    );
  }
}

/** Delete VM from every thread menu. The thread and its conversation stay; only the guest goes. */
export async function confirmAndDeleteThreadVm(threadRef: ScopedThreadRef, title: string) {
  const api = readLocalApi();
  if (!api) return;
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(
      [
        m(msg`Delete the VM of "${{ title }}"?`),
        m(
          msg(
            "Uncommitted or unpushed work in the VM is lost. The conversation stays, and the next turn or terminal starts a fresh VM from the thread's branch.",
          ),
        ),
      ].join("\n"),
      { variant: "destructive" },
    ),
  );
  if (confirmed._tag === "Failure" || !confirmed.value) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.deleteVm,
    { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not delete the VM")),
        description: isThreadVmRunActiveError(error)
          ? m(msg("The agent is working in this VM. Stop the turn, then delete the VM."))
          : (thrownErrorMessage(error, m) ?? m(msg("An error occurred."))),
      }),
    );
  }
}
