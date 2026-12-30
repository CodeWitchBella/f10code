import { msg } from "gt-i18n";
import { useAtomValue } from "@effect/atom-react";
import { resolveThreadFolders } from "@t3tools/client-runtime/agents-unavailable";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { useMessages } from "../../i18n/messages.ts";

import { useVmThreadHasFiles } from "../../state/orchestration.ts";
import { newChatDraftAtom } from "../../state/newChat.ts";
import {
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
} from "../../state/threads.ts";

/**
 * Where a thread's files are, its folder on the host, which its Git runs in, and the project's
 * name. A VM thread gets files, on its own, once its VM has its branch; until then `noFilesDetail`
 * says so.
 */
export function useThreadWorkspace(threadRef: ScopedThreadRef) {
  const thread = useAtomValue(environmentThreadDetails.threadOutlineAtom(threadRef));
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const worktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const draftProjectId = useAtomValue(newChatDraftAtom, (draft) =>
    draft?.threadId === threadRef.threadId ? draft.projectId : null,
  );
  const projectId =
    shell?.projectId ?? thread?.projection.thread.projectId ?? draftProjectId ?? null;
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, projectId));
  const m = useMessages();
  const vmHasFiles = useVmThreadHasFiles(threadRef);
  const folders = resolveThreadFolders(
    shell,
    worktreePath ?? project?.workspaceRoot ?? null,
    vmHasFiles,
  );
  return {
    thread,
    cwd: folders.files,
    gitCwd: folders.git,
    noFilesDetail:
      shell?.isolation === "vm"
        ? m(msg("Files show here once the VM has the thread's branch."))
        : m(msg("This thread does not have an active workspace path.")),
    projectName: project?.title ?? m(msg("Files")),
  };
}
