import { useAtomValue } from "@effect/atom-react";
import {
  requiredScopesForServerSettingsPatch,
  type ScopedThreadRef,
  type VmEditorSshKey,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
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
import { launchThreadVmInEditor, vmEditorSetupDialog, vmEditorSignInFailureAtom } from "./threadVm";

const WRITE_SCOPES = requiredScopesForServerSettingsPatch({ vm: { editorSsh: true } });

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

/**
 * Open VM in Zed on a server that has it off: turn it on. Once on, the dialog opens only after Zed
 * failed to sign in, and asks which of the keys Zed offered is the user's.
 */
function VmEditorSetupDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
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

  const saveAndOpen = async (vm: { editorSsh?: true; editorSshKeys?: VmEditorSshKey[] }) => {
    setSaving(true);
    const result = await updateSettings({ environmentId, input: { patch: { vm } } });
    setSaving(false);
    if (result._tag === "Failure") return;
    onClose();
    await launchThreadVmInEditor(threadRef);
  };
  const tryAgain = () => {
    onClose();
    void launchThreadVmInEditor(threadRef);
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
            {offeredKeys === null ? (
              <T>Open VM in Zed</T>
            ) : offeredKeys.length === 0 ? (
              <T>Zed couldn't sign in to the VM</T>
            ) : (
              <T>Which key is yours?</T>
            )}
          </DialogTitle>
          <DialogDescription>
            {offeredKeys === null ? (
              <T>
                Zed opens this VM's files over SSH on this computer, signing in with your own SSH
                key. Its terminal, tasks and language servers run in the VM, and the agent can
                change what Zed opens. Projects start in Zed's Restricted Mode until you trust them.
              </T>
            ) : offeredKeys.length === 0 ? (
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
          {offeredKeys === null ? (
            <p className="text-muted-foreground text-sm">
              {canWrite ? (
                <T>
                  This turns on Open VM in Zed for every VM thread on this server. The first time,
                  F10 Code asks which of your keys Zed may use. You can turn it off in Settings → VM
                  threads.
                </T>
              ) : (
                <T>This connection can't turn on Open VM in Zed. Ask the server's owner.</T>
              )}
            </p>
          ) : offeredKeys.length === 0 ? null : (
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
                      onClick={() =>
                        void saveAndOpen({
                          editorSshKeys: [
                            ...savedKeys,
                            { publicKey: key.publicKey, fingerprint: key.fingerprint },
                          ],
                        })
                      }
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
          {offeredKeys === null ? (
            <Button
              size="sm"
              disabled={!canWrite || saving}
              onClick={() => void saveAndOpen({ editorSsh: true })}
            >
              {gt`Turn on and open`}
            </Button>
          ) : offeredKeys.length === 0 ? (
            <Button size="sm" onClick={tryAgain}>
              <T>Try again</T>
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
