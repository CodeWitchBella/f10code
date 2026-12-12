import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, type ScopedThreadRef, vmWorkspaceCwd } from "@t3tools/contracts";

import { usePendingVmThreadStore } from "~/pendingVmThreadStore";
import { useProjects } from "~/state/entities";

import { useHandleNewThread } from "./useHandleNewThread";

export interface ActiveProjectTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly projectName: string;
  readonly threadRef: ScopedThreadRef;
}

/**
 * A VM thread's files are in its guest, so its `cwd` names the guest's workspace. `vm-thread`: a
 * VM thread not started yet (a VM draft, or a new server thread with a VM chosen), which has no
 * guest and whose project folder is not its workspace.
 */
export function useActiveProjectTarget(): ActiveProjectTarget | "vm-thread" | null {
  const { activeDraftThread, activeThread } = useHandleNewThread();
  const projects = useProjects();
  const pendingVmThreadId = usePendingVmThreadStore((state) => state.threadId);
  const thread = activeThread ?? activeDraftThread;
  const threadId = activeThread?.id ?? activeDraftThread?.threadId;
  const project = thread
    ? projects.find(
        (candidate) =>
          candidate.environmentId === thread.environmentId && candidate.id === thread.projectId,
      )
    : null;
  const cwd = thread?.worktreePath ?? project?.workspaceRoot;

  if (!thread || !threadId || !project || !cwd) return null;
  if (!activeThread && activeDraftThread?.isolation === "vm") return "vm-thread";
  if (
    activeThread &&
    activeThread.isolation !== "vm" &&
    activeThread.worktreePath === null &&
    activeThread.id === pendingVmThreadId
  ) {
    return "vm-thread";
  }

  return {
    environmentId: project.environmentId,
    cwd: activeThread?.isolation === "vm" ? vmWorkspaceCwd(activeThread.id) : cwd,
    projectName: project.title,
    threadRef: scopeThreadRef(thread.environmentId, threadId),
  };
}
