import { vmBranchNotice } from "@t3tools/client-runtime/agents-unavailable";
import type { EnvironmentId } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { useEnvironmentQueryData } from "../state/query";
import { vcsEnvironment } from "../state/vcs";
import type { EnvMode } from "./BranchToolbar.logic";

/** Says when a new thread's VM won't get what the user has on the chosen branch. */
export function VmBranchNotice({
  environmentId,
  cwd,
  branch,
  envMode,
  pullRequestBranch,
}: {
  environmentId: EnvironmentId;
  cwd: string | null;
  branch: string | null;
  envMode: EnvMode;
  pullRequestBranch: string | null;
}) {
  const messages = useMessages();
  const listed = useEnvironmentQueryData(
    cwd === null || branch === null
      ? null
      : vcsEnvironment.listRefs({
          environmentId,
          input: { cwd, query: branch, refKind: "vm", limit: 1 },
        }),
  );
  const notice = vmBranchNotice(
    { workspaceMode: envMode, branch, refs: listed?.refs ?? null, pullRequestBranch },
    messages,
  );
  return notice === null ? null : (
    <p role="status" className="px-3 text-xs text-muted-foreground">
      {notice}
    </p>
  );
}
