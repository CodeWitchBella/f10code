import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  allowlistCandidateHost,
  vmAllowHostQuestion,
  vmAccessChanged,
  vmViewReach,
} from "@t3tools/client-runtime/vm-access";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2NetworkBlocked } from "@t3tools/contracts/orchestrationV2";
import { vmHostTurnedOff } from "@t3tools/shared/vmAccess";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { type KeyboardEvent, type MouseEvent, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { readProject, readThreadShell, useQuietThreadProjection } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { confirmVmAllow } from "../vmAccess/confirmVmAllow";
import { useVmAccess } from "../vmAccess/useVmAccess";
import { VmAccessPanel } from "../vmAccess/VmAccessPanel";

const stopRowToggle = (event: KeyboardEvent<HTMLElement> | MouseEvent<HTMLElement>) =>
  event.stopPropagation();

/** Allows the host that a turn's notice says was refused. */
export function NetworkBlockedAllowAction({
  threadRef,
  blocked,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly blocked: OrchestrationV2NetworkBlocked;
}) {
  const host = allowlistCandidateHost(blocked.hostname);
  if (host === null) return null;
  return blocked.reason === "download-only" ? (
    <AllowAllRequestsAction threadRef={threadRef} host={host} />
  ) : (
    <AllowHostAction threadRef={threadRef} host={host} />
  );
}

/** Lets this thread do more than download from the host. */
function AllowAllRequestsAction({
  threadRef,
  host,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly host: string;
}) {
  const gt = useGT();
  const m = useMessages();
  const { savedView, canManage, change, saving, saveError } = useVmAccess({
    kind: "thread",
    ...threadRef,
  });
  if (savedView === null) return null;
  const reach = vmViewReach(savedView, host);
  if (reach === "all") {
    return (
      <span className="shrink-0 text-muted-foreground">
        <T>All requests allowed</T>
      </span>
    );
  }
  if (!canManage) return null;
  if (reach === "blocked") return <AllowHostAction threadRef={threadRef} host={host} inThread />;
  return (
    <>
      <InlineButton
        disabled={saving}
        aria-label={gt`Allow all requests to ${{ host }} in this thread`}
        onClick={async (event) => {
          event.stopPropagation();
          const question = vmAllowHostQuestion(host, m);
          if (await confirmVmAllow(question)) void change(question.change);
        }}
        onKeyDown={stopRowToggle}
      >
        <T>Allow all requests</T>
      </InlineButton>
      {saveError === null ? null : (
        <span role="alert" className="text-destructive-foreground">
          {saveError}
        </span>
      )}
    </>
  );
}

/**
 * Opens the project's VM network allowlist with the blocked host filled in, or the thread's own
 * access where the thread is what turned the host off, or its VM is another thread's.
 */
function AllowHostAction({
  threadRef,
  host,
  inThread = false,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly host: string;
  /** For a host the settings have already. */
  readonly inThread?: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const grouping = useClientSettings(selectProjectGroupingSettings);
  const thread = useQuietThreadProjection(threadRef)?.projection.thread;
  const settings = useAtomValue(
    serverEnvironment.configValueAtom(threadRef.environmentId),
  )?.settings;
  const panelRef = useRef<HTMLDivElement>(null);
  // Kept while open: allowing the host there must not close it.
  const [openAt, setOpenAt] = useState<string | null>(null);
  const turnedOff =
    openAt ??
    (thread === undefined || !settings
      ? null
      : // Only the server knows which thread's choices apply in a VM of another thread.
        inThread || thread.vmId !== undefined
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
