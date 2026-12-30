import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  mergeVmAccessChange,
  vmMentionNotice,
  type VmReading,
  vmReadingOf,
} from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadContextRecord } from "@t3tools/contracts/composerContext";
import { useAtomValue } from "@effect/atom-react";
import { T, useMessages } from "gt-react";
import { GlobeLockIcon } from "lucide-react";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";

import {
  type ComposerThreadTarget,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { collectInlineContextIds } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import { readThreadShell } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";

const NO_THREADS: ReadonlyArray<ThreadContextRecord> = [];

/**
 * Says before a send that the agent of a VM can't read a thread the composer mentions, and lets the
 * user hand it over. A pasted link makes the same chip as a pick, so a mention alone gives nothing.
 */
export function useVmMentionBanner(
  /** A started thread, or the draft that keeps its choices until it starts. */
  target:
    | { readonly projectId: ProjectId; readonly threadId: ThreadId; readonly draftId: null }
    | { readonly projectId: ProjectId; readonly threadId: null; readonly draftId: DraftId }
    | null,
  environmentId: EnvironmentId,
  composer: ComposerThreadTarget,
): ComposerBannerStackItem | null {
  const m = useMessages();
  const threadId = target?.threadId ?? null;
  const draftId = target?.draftId ?? null;
  const mentioned = useComposerDraftStore(
    useShallow((store) => {
      const draft = target === null ? null : store.getComposerDraft(composer);
      if (!draft?.threadContexts.length) return NO_THREADS;
      const referenced = new Set(collectInlineContextIds(draft.prompt));
      return draft.threadContexts.filter((record) => referenced.has(record.contextId));
    }),
  );
  const change = useComposerDraftStore((store) =>
    draftId === null ? undefined : store.getDraftSession(draftId)?.vmAccess,
  );
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const canManage = useAtomValue(
    orchestrationEnvironment.updateVmAccess.permissionAtom(environmentId),
  );
  const updateAccess = useAtomCommand(orchestrationEnvironment.updateVmAccess);
  const [saving, setSaving] = useState(false);
  const { data: view } = useEnvironmentQuery(
    target === null || mentioned.length === 0
      ? null
      : orchestrationEnvironment.vmAccess({
          environmentId,
          input:
            threadId === null
              ? {
                  projectId: target.projectId,
                  ...(change === undefined ? {} : { change }),
                }
              : { threadId },
        }),
  );
  if (view === null) return null;
  const own = threadId === null ? null : readThreadShell(scopeThreadRef(environmentId, threadId));
  const notice = vmMentionNotice(
    mentioned.map((record): { threadId: ThreadId; title: string; reading: VmReading } => ({
      threadId: record.threadId,
      title: record.title,
      reading: vmReadingOf(
        view,
        { environmentId, own },
        record,
        readThreadShell(scopeThreadRef(record.environmentId, record.threadId)),
      ),
    })),
    canManage,
    m,
  );
  if (notice === null) return null;
  const { change: handOver } = notice;
  return {
    id: "vm-mention",
    variant: "warning",
    icon: <GlobeLockIcon />,
    title: notice.title,
    description: notice.detail,
    ...(handOver === null
      ? {}
      : {
          actions: (
            <Button
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={async () => {
                if (draftId !== null) {
                  setDraftThreadContext(draftId, {
                    vmAccess: mergeVmAccessChange(change, handOver) ?? null,
                  });
                } else if (threadId !== null) {
                  setSaving(true);
                  await updateAccess({ environmentId, input: { threadId, change: handOver } });
                  setSaving(false);
                }
              }}
            >
              <T context="button, lets the agent read the mentioned threads">Let it read</T>
            </Button>
          ),
        }),
  };
}
