import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  GIVEN_CREDENTIALS_GO,
  readSharesVm,
  readVmContents,
  vmDeletionNotes,
} from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadVmEditorError, ThreadVmRunActiveError } from "@t3tools/contracts/vm";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { getMessages, msg } from "gt-react";

import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readRemoteOpenState } from "../../remoteOpen";
import { readThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { serverEnvironment } from "../../state/server";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { createThreadDialog } from "./threadOverlayRetention";

const isThreadVmRunActiveError = Schema.is(ThreadVmRunActiveError);
const isThreadVmEditorError = Schema.is(ThreadVmEditorError);

const SHARED_VM = msg("Other threads work in this VM too, so this affects them as well.");
const OTHER_THREAD_WORKING = msg(
  "The agent of another thread is working in this VM. Stop its turn first.",
);

export const threadSharesVm = (threadRef: ScopedThreadRef): Promise<boolean | undefined> =>
  readSharesVm(
    appAtomRegistry,
    readThreadShell(threadRef)?.isolation === "vm"
      ? orchestrationEnvironment.vmState({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId },
        })
      : null,
  );

/** What a thread deletion's question adds about VMs; undefined when an earlier click still asks. */
export const threadVmDeletionNotes = (threads: ReadonlyArray<EnvironmentThreadShell>) =>
  vmDeletionNotes(appAtomRegistry, orchestrationEnvironment.vmState, threads);

export function readCanDeleteThreadVm(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(orchestrationEnvironment.deleteVm.permissionAtom(environmentId));
}

export function readCanStopThreadVm(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(orchestrationEnvironment.stopVm.permissionAtom(environmentId));
}

/** Zed opens on the server's machine, so only a client there offers it. */
export function canOpenThreadVmInEditor(input: {
  readonly allowed: boolean;
  readonly available: boolean;
  readonly localExec: boolean;
}): boolean {
  return input.allowed && input.available && input.localExec;
}

export function readCanOpenThreadVmInEditor(environmentId: EnvironmentId): boolean {
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  return canOpenThreadVmInEditor({
    allowed: appAtomRegistry.get(
      orchestrationEnvironment.openVmInEditor.permissionAtom(environmentId),
    ),
    available: config?.vmEditorSsh === true,
    localExec: readRemoteOpenState(environmentId).mode === "local-exec",
  });
}

export const vmEditorSetupDialog = createThreadDialog("vm-editor-setup:dialog-thread");
/** The keys Zed offered the last time it failed to sign in. */
export const vmEditorSignInFailureAtom = Atom.make<NonNullable<ThreadVmEditorError["offeredKeys"]>>(
  [],
).pipe(Atom.keepAlive, Atom.withLabel("vm-editor-setup:sign-in-failure"));

export async function openThreadVmInEditor(threadRef: ScopedThreadRef) {
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.openVmInEditor,
    { environmentId: threadRef.environmentId, input: { threadId: threadRef.threadId } },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    // The dialog asks which of the keys Zed offered is the user's.
    if (isThreadVmEditorError(error) && error.reason === "sign-in") {
      appAtomRegistry.set(vmEditorSignInFailureAtom, error.offeredKeys ?? []);
      vmEditorSetupDialog.open(threadRef);
      return;
    }
    const m = await getMessages();
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not open the VM in Zed")),
        description:
          isThreadVmEditorError(error) && error.reason === "sandbox"
            ? m(msg("Opening VM threads in Zed is not available in the Flatpak sandbox yet."))
            : isThreadVmEditorError(error) && error.reason === "fence"
              ? m(
                  msg(
                    "Opening VM threads in Zed is not available yet on servers that run behind f10-gateway: Zed can't reach their network.",
                  ),
                )
              : (thrownErrorMessage(error, m) ?? m(msg("An error occurred."))),
      }),
    );
  }
}

/**
 * Stop VM from every thread menu: ends what runs in the VM, or what a hibernated one saved, and
 * keeps its disk. A hibernated VM's way back to a plain stopped one short of Delete VM.
 */
export async function confirmAndStopThreadVm(threadRef: ScopedThreadRef, title: string) {
  const api = readLocalApi();
  if (!api) return;
  const m = await getMessages();
  const shared = await threadSharesVm(threadRef);
  if (shared === undefined) return;
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(
      [
        m(msg`Stop the VM of "${{ title }}"?`),
        m(
          msg(
            "Everything running in the VM ends, including what a hibernated VM saved. Its disk and the conversation stay, and the next turn or terminal starts it again.",
          ),
        ),
        ...(shared ? [m(SHARED_VM)] : []),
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
          ? error.otherThread
            ? m(OTHER_THREAD_WORKING)
            : m(msg("The agent is working in this VM. Stop the turn, then stop the VM."))
          : (thrownErrorMessage(error, m) ?? m(msg("An error occurred."))),
      }),
    );
  }
}

/** Delete VM from every thread menu. The thread and its conversation stay; only the guest goes. */
export async function confirmAndDeleteThreadVm(threadRef: ScopedThreadRef, title: string) {
  const api = readLocalApi();
  if (!api) return;
  const m = await getMessages();
  const contents = await readVmContents(
    appAtomRegistry,
    orchestrationEnvironment.vmState({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  );
  if (contents === undefined) return;
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(
      [
        m(msg`Delete the VM of "${{ title }}"?`),
        m(
          msg(
            "Uncommitted or unpushed work in the VM is lost. The conversation stays, and the next turn or terminal starts a fresh VM from the thread's branch.",
          ),
        ),
        ...(contents.given ? [m(GIVEN_CREDENTIALS_GO)] : []),
        ...(contents.shared ? [m(SHARED_VM)] : []),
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
          ? error.otherThread
            ? m(OTHER_THREAD_WORKING)
            : m(msg("The agent is working in this VM. Stop the turn, then delete the VM."))
          : (thrownErrorMessage(error, m) ?? m(msg("An error occurred."))),
      }),
    );
  }
}
