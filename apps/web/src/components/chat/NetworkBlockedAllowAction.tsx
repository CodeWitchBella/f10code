import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import type { KeyboardEvent } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { readProject, readThreadShell } from "../../state/entities";
import { InlineButton } from "../ui/button";
import { allowlistCandidateHost } from "./networkBlockedNotice.logic";

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/** Opens the project's VM network allowlist with the blocked host filled in. */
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
  if (host === null) return null;
  return (
    <InlineButton
      aria-label={gt`Add ${{ host }} to this project's VM network allowlist`}
      onClick={(event) => {
        event.stopPropagation();
        const thread = readThreadShell(threadRef);
        const project = thread
          ? readProject(scopeProjectRef(threadRef.environmentId, thread.projectId))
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
