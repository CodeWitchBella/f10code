import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { requiredScopesForServerSettingsPatch } from "@t3tools/contracts/settings";
import type { VmEditorSshKey } from "@t3tools/contracts/vm";
import { T, Var } from "gt-react";
import { useState } from "react";

import { environmentSession, sessionHasScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { openThreadVmInEditor, vmEditorSetupDialog, vmEditorSignInFailureAtom } from "./threadVm";

const WRITE_SCOPES = requiredScopesForServerSettingsPatch({ vm: { editorSshKeys: [] } });

export function VmEditorSetupDialogHost() {
  const request = useAtomValue(vmEditorSetupDialog.atom);
  if (request === null) return null;
  const close = () => vmEditorSetupDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <VmEditorSetupDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

/** Opens after Zed failed to sign in to a VM, and asks which of the keys Zed offered is the user's. */
function VmEditorSetupDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const { environmentId } = threadRef;
  const canWrite = useAtomValue(environmentSession.sessionStateAtom(environmentId), (session) =>
    WRITE_SCOPES.every((scope) => sessionHasScope(session, scope)),
  );
  const savedKeys = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => settings?.vm.editorSshKeys ?? [],
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const [saving, setSaving] = useState(false);
  const offeredKeys = useAtomValue(vmEditorSignInFailureAtom);

  const confirmAndOpen = async (key: VmEditorSshKey) => {
    setSaving(true);
    const editorSshKeys = [
      ...savedKeys,
      { publicKey: key.publicKey, fingerprint: key.fingerprint },
    ];
    const result = await updateSettings({
      environmentId,
      input: { patch: { vm: { editorSshKeys } } },
    });
    setSaving(false);
    if (result._tag === "Failure") return;
    onClose();
    await openThreadVmInEditor(threadRef);
  };
  const tryAgain = () => {
    onClose();
    void openThreadVmInEditor(threadRef);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {offeredKeys.length === 0 ? (
              <T>Zed couldn't sign in to the VM</T>
            ) : (
              <T>Which key is yours?</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {offeredKeys.length === 0 ? (
              <T>
                ssh offered no key. If Zed asked whether to trust the VM's host key, accept it. If
                you have no SSH key, create one with <code>ssh-keygen -t ed25519</code>, then try
                again.
              </T>
            ) : (
              <T>
                Zed offered these SSH keys. The VM lets Zed in only with a key you confirm is yours,
                so another app on this computer can't sign in with its own.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {offeredKeys.length === 0 ? null : (
            <div className="flex flex-col gap-3">
              <ul className="flex flex-col gap-2">
                {offeredKeys.map((key) => (
                  <li
                    key={key.publicKey}
                    className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2"
                  >
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span className="break-all font-mono text-xs">
                        {key.publicKey.split(" ")[0]} {key.fingerprint}
                      </span>
                      {key.githubAccount === undefined ? (
                        <span className="text-muted-foreground text-xs">
                          <T>Not on your GitHub account</T>
                        </span>
                      ) : (
                        <span className="text-success-foreground text-xs">
                          <T>
                            Matches a key on GitHub account <Var>{key.githubAccount}</Var>
                          </T>
                        </span>
                      )}
                    </span>
                    <Button
                      size="sm"
                      variant={key.githubAccount === undefined ? "outline" : "default"}
                      disabled={!canWrite || saving}
                      onClick={() => void confirmAndOpen(key)}
                    >
                      <T>This is my key</T>
                    </Button>
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground text-sm">
                {canWrite ? (
                  <T>
                    To check a key, compare it with{" "}
                    <code>ssh-keygen -lf ~/.ssh/id_ed25519.pub</code>. You can remove keys in
                    Settings → VM threads.
                  </T>
                ) : (
                  <T>
                    This connection can't allow keys for Open VM in Zed. Ask the server's owner.
                  </T>
                )}
              </p>
            </div>
          )}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {offeredKeys.length === 0 ? (
            <Button size="sm" onClick={tryAgain}>
              <T>Try again</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
