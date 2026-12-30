import { refSearchMatches, sanitizeNewRefName } from "@t3tools/shared/git";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import { resolveSendEnvMode } from "@t3tools/shared/projectSettings";
import { mSource, msg, select, part } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { ComposerDraftWorkspaceSelection } from "../../state/use-composer-drafts";

type WorkspaceMode = "local" | "worktree";

export function resolveNewTaskWorkspaceSelection(input: {
  readonly selection: ComposerDraftWorkspaceSelection | undefined;
  readonly fallback: ComposerDraftWorkspaceSelection;
  readonly isGitRepo: boolean;
  /** A project folder that is no repository can still take a worktree of one it tracks. */
  readonly tracksGitRepositories?: boolean | undefined;
}): ComposerDraftWorkspaceSelection {
  const selection = input.selection ?? input.fallback;
  if (input.isGitRepo) return selection;
  const mode = resolveSendEnvMode({
    requestedEnvMode: selection.mode,
    isGitRepo: false,
    tracksGitRepositories: input.tracksGitRepositories === true,
  });
  return {
    mode,
    branch: null,
    worktreePath: null,
    ...(selection.repositories !== undefined ? { repositories: selection.repositories } : {}),
  };
}

export function resolveNewTaskBranchLabel(
  input: {
    readonly branchName: string | null;
    readonly workspaceMode: WorkspaceMode;
    readonly pullRequestReference?: string;
  },
  resolve: MessageResolver = mSource,
): string {
  if (input.pullRequestReference) {
    const parsed = sourceControlClients.parseChangeRequestUrl(input.pullRequestReference);
    if (parsed)
      return resolve(
        msg`${select(
          { term: changeRequestTermKind(parsed.definition.changeRequest) },
          {
            mr: part`From MR #${{ number: parsed.link.number }}`,
            cr: part`From change request #${{ number: parsed.link.number }}`,
            other: part`From PR #${{ number: parsed.link.number }}`,
          },
        )}`,
      );
  }
  if (!input.branchName) {
    return resolve(msg("Choose branch"));
  }

  if (input.workspaceMode === "local") {
    return input.branchName;
  }

  return resolve(msg`From ${{ branchName: input.branchName }}`);
}

export function filterNewTaskBranches<T extends { readonly name: string }>(
  branches: ReadonlyArray<T>,
  rawQuery: string,
): ReadonlyArray<T> {
  const query = sanitizeNewRefName(rawQuery);
  return query.length === 0
    ? branches
    : branches.filter((branch) => refSearchMatches(branch.name, query));
}

/**
 * A draft with no chosen branch works on, or starts from, the default one. It is derived, never
 * written back, so a late ref list or t3.json default still wins.
 */
export function fillNewTaskWorkspaceBranch(input: {
  readonly selection: ComposerDraftWorkspaceSelection;
  readonly branches: ReadonlyArray<{ readonly name: string; readonly isDefault: boolean }>;
  readonly defaultModeSettled: boolean;
}): ComposerDraftWorkspaceSelection {
  const { selection } = input;
  if (selection.branch !== null || !input.defaultModeSettled) return selection;
  const branch = input.branches.find((candidate) => candidate.isDefault);
  return branch === undefined ? selection : { ...selection, branch: branch.name };
}

/**
 * The workspace a new-task draft starts in: its own selection, else the
 * project's default mode, with the branch filled in as above. The new-task
 * flow, its send path and the home pending-drafts list all resolve through
 * this, so what each shows is what is sent.
 */
export function resolveNewTaskDraftWorkspace(input: {
  readonly selection: ComposerDraftWorkspaceSelection | undefined;
  readonly canChooseWorkspace: boolean;
  readonly defaultMode: WorkspaceMode;
  readonly defaultModeSettled: boolean;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories?: boolean | undefined;
  readonly branches: Parameters<typeof fillNewTaskWorkspaceBranch>[0]["branches"];
}): ComposerDraftWorkspaceSelection {
  const selection = input.canChooseWorkspace ? input.selection : undefined;
  return fillNewTaskWorkspaceBranch({
    selection: resolveNewTaskWorkspaceSelection({
      selection,
      fallback: { mode: input.defaultMode, branch: null, worktreePath: null },
      isGitRepo: input.isGitRepo,
      tracksGitRepositories: input.tracksGitRepositories,
    }),
    branches: input.branches,
    defaultModeSettled: selection?.mode !== undefined || input.defaultModeSettled,
  });
}
