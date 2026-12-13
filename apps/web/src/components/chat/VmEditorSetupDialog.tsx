import { useAtomValue } from "@effect/atom-react";
import { requiredScopesForServerSettingsPatch, type ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { environmentSession, sessionHasScope } from "~/state/session";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { DialogWindow } from "../DialogWindow";
import { CopyLine, sshIncludeLine } from "../settings/VmEditorSshSettings";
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

const TURN_ON = { vm: { editorSsh: true } } as const;
const TURN_ON_SCOPES = requiredScopesForServerSettingsPatch(TURN_ON);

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
 * Open VM in Zed on a server that has it off: the one ssh line, then turn it on. Once it's on,
 * the dialog only opens after Zed failed to sign in, so it asks for the line again.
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
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canTurnOn = useAtomValue(environmentSession.sessionStateAtom(environmentId), (session) =>
    TURN_ON_SCOPES.every((scope) => sessionHasScope(session, scope)),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: true });
  const [saving, setSaving] = useState(false);
  const path = config?.vmEditorSshConfig;
  const failure = useAtomValue(vmEditorSignInFailureAtom);
  const turnedOn = failure !== null;
  const tryAgain = () => {
    onClose();
    void launchThreadVmInEditor(threadRef);
  };

  const turnOnAndOpen = async () => {
    setSaving(true);
    const result = await updateSettings({ environmentId, input: { patch: TURN_ON } });
    setSaving(false);
    if (result._tag === "Failure") return;
    onClose();
    await launchThreadVmInEditor(threadRef);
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
            {turnedOn ? <T>Zed couldn't sign in to the VM</T> : <T>Open VM in Zed</T>}
          </DialogTitle>
          <DialogDescription>
            {failure === null ? null : failure.refusedKeys.length === 0 ? (
              <T>
                ssh closed the connection without offering a key, usually because it didn't accept
                the VM's host key. F10 Code's SSH config tells ssh which host key to expect.
              </T>
            ) : (
              <T>
                The VM refused the keys Zed offered. It accepts only F10 Code's own key, which ssh
                uses once your ssh config includes F10 Code's SSH config.
              </T>
            )}
            {turnedOn ? null : (
              <T>
                Zed opens this VM's files over SSH on this computer. Its terminal, tasks and
                language servers run in the VM, and the agent can change what Zed opens. Projects
                start in Zed's Restricted Mode until you trust them.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {failure === null || failure.refusedKeys.length === 0 ? null : (
              <dl className="flex flex-col gap-1 text-sm">
                <dt className="text-muted-foreground">
                  <T>Keys the VM refused</T>
                </dt>
                {failure.refusedKeys.map((key) => (
                  <dd key={key} className="break-all font-mono text-xs">
                    {key}
                  </dd>
                ))}
                {failure.appKey === undefined ? null : (
                  <>
                    <dt className="mt-1 text-muted-foreground">
                      <T>F10 Code's key</T>
                    </dt>
                    <dd className="break-all font-mono text-xs">{failure.appKey}</dd>
                  </>
                )}
              </dl>
            )}
            {path === undefined ? null : (
              <div className="flex flex-col gap-2">
                <p className="text-sm">
                  {turnedOn ? (
                    <T>
                      Check that this line is at the top of <code>~/.ssh/config</code>, before any{" "}
                      <code>Host</code> or <code>Match</code> line. If a tool such as home-manager
                      writes that file, add the line there.
                    </T>
                  ) : (
                    <T>
                      Once, add this line at the top of <code>~/.ssh/config</code>:
                    </T>
                  )}
                </p>
                <CopyLine text={sshIncludeLine(path)} />
              </div>
            )}
            {turnedOn ? null : (
              <p className="text-muted-foreground text-sm">
                {canTurnOn ? (
                  <T>
                    This turns on Open VM in Zed for every VM thread on this server. You can turn it
                    off in Settings → VM threads.
                  </T>
                ) : (
                  <T>This connection can't turn on Open VM in Zed. Ask the server's owner.</T>
                )}
              </p>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {turnedOn ? (
            <Button size="sm" onClick={tryAgain}>
              <T>Try again</T>
            </Button>
          ) : (
            <Button size="sm" disabled={!canTurnOn || saving} onClick={() => void turnOnAndOpen()}>
              {gt`Turn on and open`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
