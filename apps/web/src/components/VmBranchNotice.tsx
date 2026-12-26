import { vmBranchNotice } from "@t3tools/client-runtime/agents-unavailable";
import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";

import { vcsEnvironment, vcsStatusRevalidation } from "../state/vcs";
import type { EnvMode } from "./BranchToolbar.logic";

const NOT_ASKED = Atom.make(null).pipe(Atom.withLabel("web:vm-branch-state:none"));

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
  // An edit or commit made in another app shows once the user comes back to the window.
  useAtomMount(vcsStatusRevalidation(cwd === null ? null : { environmentId, cwd }));
  const state = useAtomValue(
    cwd === null || branch === null
      ? NOT_ASKED
      : vcsEnvironment.vmBranchState({ environmentId, cwd, branch }),
  );
  const notice = vmBranchNotice(
    { workspaceMode: envMode, branch, state, pullRequestBranch },
    messages,
  );
  return notice === null ? null : (
    <p role="status" className="px-3 text-xs text-muted-foreground">
      {notice}
    </p>
  );
}
