import type { ConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostFolderOverride } from "@t3tools/contracts/hostFolderOverride";
import { hostFolderCommand } from "@t3tools/shared/hostCommands";
import * as Predicate from "effect/Predicate";
import { T, Var } from "gt-react";
import { create } from "zustand";

import { APP_BASE_NAME } from "../branding";
import { isDesktopLocalConnectionTarget } from "../connection/desktopLocal";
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

/**
 * A sandboxed server sees a host folder only after the user grants it with a Flatpak override
 * and restarts the app; the app composes the command, the user runs it. `machine` names where to run
 * it: null for this computer.
 */
export type HostFolderAccessRequest =
  | {
      readonly kind: "grant";
      readonly override: HostFolderOverride;
      readonly machine: string | null;
    }
  | { readonly kind: "revoke"; readonly folders: ReadonlyArray<HostFolderRevoke> };

/** A removed project's folder the sandbox can still see, and the command that takes it back. */
export interface HostFolderRevoke {
  readonly path: string;
  readonly command: string;
  readonly machine: string | null;
}

/** The grant command a sandboxed server answered a project add with, if that is the failure. */
export function hostFolderOverrideOf(error: unknown): HostFolderOverride | null {
  return (Predicate.isTagged(error, "ProjectMutationError") ||
    Predicate.isTagged(error, "SourceControlRepositoryError")) &&
    Predicate.hasProperty(error, "hostFolderOverride")
    ? (error.hostFolderOverride as HostFolderOverride)
    : null;
}

/** Where the user runs a host command for an environment: null when that is this computer. */
export function hostCommandMachine(
  environment: {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly entry: { readonly target: ConnectionTarget };
  },
  primaryEnvironmentId: EnvironmentId | null,
): string | null {
  const local =
    window.desktopBridge !== undefined &&
    (environment.environmentId === primaryEnvironmentId ||
      isDesktopLocalConnectionTarget(environment.entry.target));
  return local ? null : environment.label;
}

const useRequest = create<{ request: HostFolderAccessRequest | null; session: number }>(() => ({
  request: null,
  session: 0,
}));

export function openHostFolderAccess(request: HostFolderAccessRequest) {
  useRequest.setState((state) => ({ request, session: state.session + 1 }));
}

export const isHostFolderAccessOpen = () => useRequest.getState().request !== null;

function close() {
  useRequest.setState({ request: null });
}

export function HostFolderAccessDialogHost() {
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
          <HostFolderAccessContent request={request} />
          <DialogFooter>
            <Button onClick={close}>
              <T>Done</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </DialogWindow>
  );
}

function HostFolderAccessContent({ request }: { readonly request: HostFolderAccessRequest }) {
  const app = APP_BASE_NAME;
  if (request.kind === "revoke") {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>Remove access to the folder</T>
          </DialogTitle>
        </DialogHeader>
        <DialogPanel>
          {request.folders.map((folder) => (
            <div key={`${folder.machine}:${folder.path}`} className="flex flex-col gap-2">
              <p className="text-muted-foreground text-sm">
                {folder.machine === null ? (
                  <T>
                    The project is removed, but <Var>{app}</Var> can still see{" "}
                    <code>
                      <Var>{folder.path}</Var>
                    </code>
                    . To take that access away, run this in a terminal on this computer, then
                    restart <Var>{app}</Var>.
                  </T>
                ) : (
                  <T>
                    The project is removed, but <Var>{app}</Var> can still see{" "}
                    <code>
                      <Var>{folder.path}</Var>
                    </code>
                    . To take that access away, run this in a terminal on{" "}
                    <Var>{folder.machine}</Var>, then restart <Var>{app}</Var> there.
                  </T>
                )}
              </p>
              <CommandBlock command={folder.command} wrap />
            </div>
          ))}
        </DialogPanel>
      </>
    );
  }
  const { override } = request;
  const command = override.kind === "refused" ? null : hostFolderCommand(override.path, "grant");
  if (command === null) {
    return (
      <>
        <DialogHeader>
          <DialogTitle>
            <T>
              <Var>{app}</Var> can't use this folder
            </T>
          </DialogTitle>
          <DialogDescription>
            {override.kind === "refused" ? (
              override.reason
            ) : (
              <T>
                Its server asked for a folder that <Var>{app}</Var> won't give it:{" "}
                <code>
                  <Var>{override.path}</Var>
                </code>
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <p className="text-muted-foreground text-sm">
            <T>
              <Var>{app}</Var> runs in a sandbox and sees only folders you give it. Choose a folder
              in your home that isn't hidden, or clone the project from its Git URL.
            </T>
          </p>
        </DialogPanel>
      </>
    );
  }
  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>
            Give <Var>{app}</Var> access to this folder
          </T>
        </DialogTitle>
        <DialogDescription>
          {request.machine === null ? (
            <T>
              <Var>{app}</Var> runs in a sandbox and can't see{" "}
              <code>
                <Var>{override.path}</Var>
              </code>{" "}
              yet. Create the folder on this computer if it doesn't exist, since Flatpak skips
              missing folders. It must be a real folder, not a link to one. Then run this in a
              terminal, restart <Var>{app}</Var>, and try again.
            </T>
          ) : (
            <T>
              <Var>{app}</Var> runs in a sandbox and can't see{" "}
              <code>
                <Var>{override.path}</Var>
              </code>{" "}
              yet. Create the folder on <Var>{request.machine}</Var> if it doesn't exist, since
              Flatpak skips missing folders. It must be a real folder, not a link to one. Then run
              this in a terminal there, restart <Var>{app}</Var> there, and try again.
            </T>
          )}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <CommandBlock command={command} wrap />
      </DialogPanel>
    </>
  );
}
