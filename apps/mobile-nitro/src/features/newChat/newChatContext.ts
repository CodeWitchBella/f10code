import { useAtomValue } from "@effect/atom-react";
import { resolveAgentsUnavailable } from "@t3tools/client-runtime/agents-unavailable";
import { buildHomeProjectScopes } from "@t3tools/client-runtime/state/home-project-scopes";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { composerDraftsAtom } from "../../state/composerDrafts.ts";
import { environmentCatalog } from "../../state/environments.ts";
import { defaultWorkspaceMode, type NewChatDraft, projectSettingsOf } from "../../state/newChat.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { serverEnvironment } from "../../state/server.ts";
import { workspaceConnections } from "../../state/threadList.ts";
import { environmentProjects, environmentThreadShells } from "../../state/threads.ts";
import { vcsEnvironment } from "../../state/vcs.ts";

const NO_RESULT = Atom.make(AsyncResult.initial<never>()).pipe(
  Atom.withLabel("nitro:new-chat:none"),
);

/** Every enabled environment, as apps/mobile's new task offers; an offline one queues the thread. */
export const newChatTargetsAtom = Atom.make((get) =>
  get(workspaceConnections.environmentsAtom).flatMap((environment) =>
    environment.isEnabled
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.environmentLabel,
            connected: environment.connectionState === "connected",
            pinned: environment.isPinned,
          },
        ]
      : [],
  ),
).pipe(Atom.withLabel("nitro:new-chat-targets"));

/** The project a draft opens on: the one with the latest thread, else the first listed. */
function useDefaultProject(
  environmentId: EnvironmentId | null,
  projects: ReadonlyArray<EnvironmentProject>,
) {
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  if (environmentId === null) return null;
  const latest = threads
    .filter((thread) => thread.environmentId === environmentId && thread.archivedAt === null)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
  return projects.find((project) => project.id === latest?.projectId) ?? projects[0] ?? null;
}

/** Where a new-thread draft runs, resolved against what the environment reports. */
export function useNewChatContext(draft: NewChatDraft) {
  const m = useMessages();
  const useLastProject = useAtomValue(preferencesAtom, (p) => p.useLastProjectForNewThreads);
  const projectGroupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const targets = useAtomValue(newChatTargetsAtom);
  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const targetById = new Map(targets.map((entry) => [entry.environmentId, entry]));
  const defaultTargets = [...catalog.entries.keys()].flatMap((id) => {
    const entry = targetById.get(id);
    return entry !== undefined ? [entry] : [];
  });
  const target =
    (draft.environmentId !== null ? targetById.get(draft.environmentId) : undefined) ??
    defaultTargets.find((entry) => entry.connected) ??
    defaultTargets[0] ??
    null;
  const environmentId = target?.environmentId ?? null;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const environmentAllProjects = allProjects.filter(
    (project) => project.environmentId === environmentId,
  );
  const projects = environmentAllProjects.filter(
    (project) => !isScratchProject(project, config?.scratchWorkspaceRoot),
  );
  const latestProject = useDefaultProject(environmentId, projects);
  const fallbackProject = useLastProject
    ? latestProject
    : projects.length === 1
      ? (projects[0] ?? null)
      : null;
  const hasSavedProject = useAtomValue(
    composerDraftsAtom,
    (drafts) =>
      drafts[`${draft.environmentId}:${draft.threadId}`]?.newChat?.projectId === draft.projectId,
  );
  const explicitProject =
    draft.projectId === null || (hasSavedProject && draft.environmentId !== environmentId)
      ? null
      : (environmentAllProjects.find((entry) => entry.id === draft.projectId) ?? null);
  const project = explicitProject ?? (hasSavedProject ? null : fallbackProject);
  const isScratchDraft =
    project !== null && isScratchProject(project, config?.scratchWorkspaceRoot);
  // The project's name as the thread list groups it (its repository), like apps/mobile's heading.
  const scopes = useMemo(
    () =>
      buildHomeProjectScopes(
        { projects: allProjects, environmentId: null, projectGroupingMode },
        m,
      ),
    [allProjects, projectGroupingMode, m],
  );
  const projectLabel =
    project === null
      ? null
      : (scopes.find((scope) =>
          scope.projectRefs.some(
            (ref) => ref.environmentId === project.environmentId && ref.projectId === project.id,
          ),
        )?.title ?? project.title);
  const scratchOffered = (config?.scratchWorkspaceRoot ?? null) !== null;
  const scratchReady = scratchOffered && target?.connected === true;
  const scratchNeedsProject = !scratchOffered && config !== null;

  const branchesResult = useAtomValue(
    environmentId !== null && project !== null && !isScratchDraft && project.workspaceRoot !== ""
      ? vcsEnvironment.listRefs({
          environmentId,
          input: { cwd: project.workspaceRoot, limit: 100 },
        })
      : NO_RESULT,
  );
  const branchList = AsyncResult.getOrElse(branchesResult, () => null);
  const isGitRepo = !isScratchDraft && (branchList?.isRepo ?? false);
  const currentBranch =
    branchList?.refs.find((branch) => !branch.isRemote && branch.current)?.name ?? null;
  // The default may only exist as origin/<default>, so remote refs count too.
  const defaultBranch = branchList?.refs.find((branch) => branch.isDefault)?.name ?? null;
  const canWorktree = isGitRepo;
  const workspaceMode = canWorktree
    ? (draft.workspaceMode ?? defaultWorkspaceMode(config, project))
    : "local";
  // A new worktree starts from the default branch, as apps/mobile's fillNewTaskWorkspaceBranch.
  const baseBranch = draft.baseBranch ?? defaultBranch ?? currentBranch;
  const startFromOrigin =
    isGitRepo &&
    (draft.startFromOrigin ?? projectSettingsOf(config, project).newWorktreesStartFromOrigin);
  return {
    targets,
    allProjects,
    target,
    environmentId,
    config,
    projects,
    scratchOffered,
    scratchReady,
    scratchNeedsProject,
    agentsUnavailable: resolveAgentsUnavailable(config, target?.label ?? "", m),
    isScratchDraft,
    fallbackProject,
    project,
    projectLabel,
    branchesResult,
    branchList,
    isGitRepo,
    currentBranch,
    defaultBranch,
    canWorktree,
    workspaceMode,
    baseBranch,
    startFromOrigin,
  };
}
