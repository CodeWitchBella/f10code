import { vmBranchNotice } from "@t3tools/client-runtime/agents-unavailable";
import {
  supportsVmLocalChanges,
  vmLocalChangesLaunch,
  vmLocalChangesOption,
} from "@t3tools/client-runtime/vm-local-changes";
import { AuthFilesystemReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { type M, useMessages } from "gt-react";
import { useId } from "react";

import { type DraftId, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { useEnvironmentScope } from "../state/session";
import { vcsEnvironment, vcsStatusRevalidation } from "../state/vcs";
import type { EnvMode } from "./BranchToolbar.logic";
import { Checkbox } from "./ui/checkbox";

const NOT_ASKED = Atom.make(null).pipe(Atom.withLabel("web:vm-branch-state:none"));

/** Says what a new thread's VM won't get of the project folder, or offers to include it. */
export function VmBranchNotice({
  environmentId,
  cwd,
  branch,
  envMode,
  pullRequestBranch,
  draftId,
}: {
  environmentId: EnvironmentId;
  cwd: string | null;
  branch: string | null;
  envMode: EnvMode;
  pullRequestBranch: string | null;
  draftId: DraftId | null;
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
  const selected = useComposerDraftStore(
    (store) => draftId !== null && store.getDraftSession(draftId)?.includesLocalChanges === true,
  );
  const canReadFiles = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const serverConfig = useAtomValue(environmentServerConfigsAtom).get(environmentId);
  const supported = supportsVmLocalChanges(serverConfig) && canReadFiles;
  const localState = useAtomValue(
    cwd === null || draftId === null || !supported
      ? NOT_ASKED
      : vcsEnvironment.vmLocalChanges({ environmentId, cwd }),
  );
  const option =
    draftId === null
      ? null
      : vmLocalChangesOption(
          {
            supported,
            state: localState,
            selected,
            branch,
            workspaceMode: envMode,
            pullRequest: pullRequestBranch !== null,
          },
          messages,
        );
  const labelId = useId();
  const detailId = useId();
  return (
    <>
      {notice === null || selected ? null : (
        <p role="status" className="px-3 text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      {option === null || draftId === null ? null : (
        <label className="flex items-start gap-2 px-3 py-1 text-xs text-foreground">
          <Checkbox
            checked={selected}
            disabled={!selected && option.startsFrom === undefined}
            aria-labelledby={labelId}
            {...(option.detail === null ? {} : { "aria-describedby": detailId })}
            onCheckedChange={(checked) =>
              useComposerDraftStore.getState().setDraftThreadContext(draftId, {
                includesLocalChanges: checked,
                ...(checked && option.startsFrom !== undefined
                  ? { branch: option.startsFrom, branchIsDefault: false }
                  : {}),
              })
            }
          />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span id={labelId}>{option.label}</span>
            {option.detail === null ? null : (
              <span
                id={detailId}
                role="status"
                className="break-words whitespace-pre-line text-muted-foreground"
              >
                {option.detail}
              </span>
            )}
          </span>
        </label>
      )}
    </>
  );
}

/** What a draft's launch brings from the project folder, or why it can't start that way now. */
export function readDraftLocalChanges(
  input: {
    readonly draftId: DraftId | null;
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly branch: string | null;
    readonly envMode: EnvMode;
  },
  resolve: M,
) {
  const { draftId, environmentId, cwd } = input;
  const draft = draftId === null ? null : useComposerDraftStore.getState().getDraftSession(draftId);
  if (draft?.includesLocalChanges !== true) return {};
  const supported = supportsVmLocalChanges(
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId),
  );
  return vmLocalChangesLaunch(
    {
      supported,
      state: supported
        ? appAtomRegistry.get(vcsEnvironment.vmLocalChanges({ environmentId, cwd }))
        : null,
      selected: true,
      branch: input.branch,
      workspaceMode: input.envMode,
      pullRequest: false,
    },
    resolve,
  );
}
