import type { DesktopManualUpdate } from "@t3tools/contracts/ipc";
import {
  FLATPAK_ALLOW_UPDATES_COMMAND,
  FLATPAK_UPDATE_COMMAND,
} from "@t3tools/shared/hostCommands";
import { T, Var } from "gt-react";
import type { ReactNode } from "react";
import { create } from "zustand";

import { APP_BASE_NAME } from "../branding";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { CommandBlock } from "./CommandBlock";
import { DialogWindow } from "./DialogWindow";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";

/** An update Flatpak left to the user: they run a command on this computer, then come back here. */
interface ManualUpdateRequest {
  readonly reason: DesktopManualUpdate;
  readonly retry: () => void;
  readonly restart: (version: string) => void;
}

const useRequest = create<{ request: ManualUpdateRequest | null; session: number }>(() => ({
  request: null,
  session: 0,
}));

export function openManualUpdate(request: ManualUpdateRequest) {
  useRequest.setState((state) => ({ request, session: state.session + 1 }));
}

function close() {
  useRequest.setState({ request: null });
}

export function ManualUpdateDialogHost() {
  const request = useRequest((state) => state.request);
  const session = useRequest((state) => state.session);
  if (request === null) return null;
  return (
    <DialogWindow key={session} onWindowClosed={close}>
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogPopup className="sm:max-w-xl">
          {request.reason === "new-permissions" ? (
            <InstallOutsideContent restart={request.restart} />
          ) : (
            <AllowUpdatesContent reason={request.reason} retry={request.retry} />
          )}
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}

function Step({ number, children }: { readonly number: number; readonly children: ReactNode }) {
  return (
    <li className="flex gap-3 text-sm">
      <span
        aria-hidden
        className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-xs tabular-nums"
      >
        {number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">{children}</div>
    </li>
  );
}

function InstallOutsideContent({ restart }: { readonly restart: (version: string) => void }) {
  const app = APP_BASE_NAME;
  const state = useDesktopUpdateState();
  const installed = state?.status === "downloaded" ? state.downloadedVersion : null;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Finish this update in a terminal</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            Flatpak can't install this version from inside <Var>{app}</Var>, usually because it
            needs a permission your version doesn't have. Only you can grant that.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ol className="m-0 flex list-none flex-col gap-4 p-0">
          <Step number={1}>
            <p>
              <T>
                Run this in a terminal on this computer. It shows any new permissions and asks
                before it installs.
              </T>
            </p>
            <CommandBlock command={FLATPAK_UPDATE_COMMAND} wrap />
          </Step>
          <Step number={2}>
            <p>
              <T>
                Come back here and restart <Var>{app}</Var>. Restarting interrupts running tasks.
              </T>
            </p>
            <p
              aria-live="polite"
              className={installed ? "text-success-foreground" : "text-muted-foreground"}
            >
              {installed ? (
                <T>The update is installed.</T>
              ) : (
                <T>Waiting for the update to be installed…</T>
              )}
            </p>
          </Step>
        </ol>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={close}>
          <T>Later</T>
        </Button>
        <Button
          disabled={installed === null}
          onClick={() => {
            close();
            if (installed !== null) restart(installed);
          }}
        >
          <T>Restart now</T>
        </Button>
      </DialogFooter>
    </>
  );
}

function AllowUpdatesContent({
  reason,
  retry,
}: {
  readonly reason: "not-allowed" | "cannot-ask";
  readonly retry: () => void;
}) {
  const app = APP_BASE_NAME;
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>
            Allow <Var>{app}</Var> to update itself
          </T>
        </DialogTitle>
        <DialogDescription>
          {reason === "cannot-ask" ? (
            <T>
              Flatpak asks you before an app updates itself, but it can't show that question on this
              desktop. You can answer it in a terminal instead. You only need to do this once.
            </T>
          ) : (
            <T>
              Flatpak is set not to let <Var>{app}</Var> update itself. You can change that in a
              terminal. You only need to do this once.
            </T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <ol className="m-0 flex list-none flex-col gap-4 p-0">
          <Step number={1}>
            <p>
              <T>Run this in a terminal on this computer.</T>
            </p>
            <CommandBlock command={FLATPAK_ALLOW_UPDATES_COMMAND} wrap />
          </Step>
          <Step number={2}>
            <p>
              <T>Come back here and try the update again.</T>
            </p>
          </Step>
        </ol>
      </DialogPanel>
      <DialogFooter>
        <Button variant="outline" onClick={close}>
          <T>Later</T>
        </Button>
        <Button
          onClick={() => {
            close();
            retry();
          }}
        >
          <T>Try again</T>
        </Button>
      </DialogFooter>
    </>
  );
}
