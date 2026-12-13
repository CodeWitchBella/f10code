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
import { launchThreadVmInEditor, vmEditorSetupDialog } from "./threadVm";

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

/** First Open VM in Zed on a server that has it off: the one ssh line, then turn it on. */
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
            <T>Open VM in Zed</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Zed opens this VM's files over SSH on this computer. Its terminal, tasks and language
              servers run in the VM, and the agent can change what Zed opens. Projects start in
              Zed's Restricted Mode until you trust them.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {path === undefined ? null : (
              <div className="flex flex-col gap-2">
                <p className="text-sm">
                  <T>
                    Once, add this line at the top of <code>~/.ssh/config</code>:
                  </T>
                </p>
                <CopyLine text={sshIncludeLine(path)} />
              </div>
            )}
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
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button size="sm" disabled={!canTurnOn || saving} onClick={() => void turnOnAndOpen()}>
            {gt`Turn on and open`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
