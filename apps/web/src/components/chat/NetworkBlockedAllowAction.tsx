import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { allowlistCandidateHost, vmAccessChanged } from "@t3tools/client-runtime/vm-access";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { vmHostTurnedOff } from "@t3tools/shared/vmAccess";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { type KeyboardEvent, type MouseEvent, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { readProject, readThreadShell, useQuietThreadProjection } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { VmAccessPanel } from "../vmAccess/VmAccessPanel";

const stopRowToggle = (event: KeyboardEvent<HTMLElement> | MouseEvent<HTMLElement>) =>
  event.stopPropagation();

/**
 * Opens the project's VM network allowlist with the blocked host filled in, or the thread's own
 * access where the thread is what turned the host off, or its VM is another thread's.
 */
export function NetworkBlockedAllowAction({
  threadRef,
  hostname,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly hostname: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const host = allowlistCandidateHost(hostname);
  const thread = useQuietThreadProjection(threadRef)?.projection.thread;
  const settings = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
  )?.settings;
  const panelRef = useRef<HTMLDivElement>(null);
  // Kept while open: allowing the host there must not close it.
  const [openAt, setOpenAt] = useState<string | null>(null);
  if (host === null) return null;
  const turnedOff =
    openAt ??
    (thread === undefined || !settings
      ? null
      : // Only the server knows which thread's choices apply in a VM of another thread.
        thread.vmId !== undefined
        ? host
        : vmHostTurnedOff(settings, thread.projectId, thread, host));
  if (thread !== undefined && turnedOff !== null) {
    return (
      <Popover open={openAt !== null} onOpenChange={(open) => setOpenAt(open ? turnedOff : null)}>
        <PopoverTrigger
          render={
            <InlineButton
              aria-label={gt`Allow ${{ host }} in this thread's VM access`}
              onClick={stopRowToggle}
              onKeyDown={stopRowToggle}
            >
              <T>Allow host</T>
            </InlineButton>
          }
        />
        <PopoverPopup
          side="top"
          align="start"
          width="md"
          padding="none"
          aria-label={gt`VM access`}
          initialFocus={panelRef}
          onClick={stopRowToggle}
          onKeyDown={stopRowToggle}
        >
          <VmAccessPanel
            ref={panelRef}
            findHost={turnedOff}
            target={{
              kind: "thread",
              environmentId: threadRef.environmentId,
              threadId: threadRef.threadId,
              projectId: thread.projectId,
              changed: vmAccessChanged(thread),
            }}
          />
        </PopoverPopup>
      </Popover>
    );
  }
  return (
    <InlineButton
      aria-label={gt`Add ${{ host }} to this project's VM network allowlist`}
      onClick={(event) => {
        event.stopPropagation();
        const shell = readThreadShell(threadRef);
        const project = shell
          ? readProject(scopeProjectRef(threadRef.environmentId, shell.projectId))
          : null;
        if (!project) return;
        void navigate({
          to: "/settings/projects",
          search: {
            project: deriveLogicalProjectKeyFromSettings(project, grouping),
            machine: threadRef.environmentId,
            checkout: undefined,
            vmAllowHost: host,
          },
          hash: "vm-network-allowlist",
        });
      }}
      onKeyDown={stopRowToggle}
    >
      <T>Allow host</T>
    </InlineButton>
  );
}
