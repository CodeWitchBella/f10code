import { resolveThreadFolders } from "@t3tools/client-runtime/agents-unavailable";

import { useSelectedThreadWorktreePath } from "./use-thread-detail";
import { useThreadSelection } from "./use-thread-selection";
import { resolvePreferredThreadWorktreePath } from "../features/terminal/terminalLaunchContext";

export function useSelectedThreadWorktree() {
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const detailWorktreePath = useSelectedThreadWorktreePath();

  const selectedThreadWorktreePath = resolvePreferredThreadWorktreePath({
    threadShellWorktreePath: selectedThread?.worktreePath ?? null,
    threadDetailWorktreePath: detailWorktreePath,
  });

  const folders = resolveThreadFolders(
    selectedThread,
    selectedThreadWorktreePath ?? selectedThreadProject?.workspaceRoot ?? null,
  );
  return {
    selectedThreadWorktreePath,
    /** The thread's folder on the host, where its Git status and actions run. */
    selectedThreadCwd: folders.git,
    selectedThreadFilesCwd: folders.files,
    vmThread: selectedThread?.isolation === "vm",
  };
}
