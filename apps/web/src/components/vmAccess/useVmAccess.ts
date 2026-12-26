import { mergeVmAccessChange, previewVmAccess } from "@t3tools/client-runtime/vm-access";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  VmAccessChange,
  VmAccessView,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { useState } from "react";

import { useEnvironment } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

export type VmAccessTarget = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
} & (
  | {
      readonly kind: "thread";
      readonly threadId: ThreadId;
      /** Whether it stores choices of its own. */
      readonly changed: boolean;
    }
  | {
      /** Threads that don't exist yet: a draft's, or those a scheduled task starts. */
      readonly kind: "draft" | "task";
      readonly change: VmAccessChange | undefined;
      readonly onChange: (next: VmAccessChange | undefined) => void;
    }
);

/** The access a target has now and how to change it. `view` is null until the server said it. */
export function useVmAccess(target: VmAccessTarget) {
  const m = useMessages();
  const { environmentId, projectId } = target;
  const environment = useEnvironment(environmentId);
  const connected = environment?.connection.phase === "connected";
  const canManage = useAtomValue(
    orchestrationEnvironment.updateVmAccess.permissionAtom(environmentId),
  );
  const chosen = target.kind === "thread" ? undefined : target.change;
  const input =
    target.kind === "thread"
      ? { threadId: target.threadId }
      : { projectId, ...(chosen === undefined ? {} : { change: chosen }) };
  const query = useEnvironmentQuery(
    connected ? orchestrationEnvironment.vmAccess({ environmentId, input }) : null,
  );
  const updateAccess = useAtomCommand(orchestrationEnvironment.updateVmAccess, {
    reportFailure: false,
  });
  const [saving, setSaving] = useState<ReadonlyArray<VmAccessChange>>([]);
  const [saved, setSaved] = useState<{ readonly view: VmAccessView; readonly at: number } | null>(
    null,
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  // A draft asks again with each change; its last answer stands in until the next one.
  const [answered, setAnswered] = useState<VmAccessView | null>(null);
  if (query.data !== null && query.data !== answered) setAnswered(query.data);

  const latest = saved !== null && saved.at >= query.dataUpdatedAt ? saved.view : query.data;
  const current =
    target.kind !== "thread"
      ? (query.data ??
        (answered === null ? null : previewVmAccess(answered, { ...chosen, reset: true })))
      : latest === null
        ? null
        : saving.reduce(previewVmAccess, latest);

  const change = async (next: VmAccessChange) => {
    setSaveError(null);
    if (target.kind !== "thread") {
      target.onChange(mergeVmAccessChange(target.change, next));
      return;
    }
    setSaving((all) => [...all, next]);
    const result = await updateAccess({
      environmentId,
      input: { threadId: target.threadId, change: next },
    });
    if (result._tag === "Success") setSaved({ view: result.value, at: Date.now() });
    else setSaveError(formatEnvironmentQueryError(result.cause, m));
    setSaving((all) => all.filter((entry) => entry !== next));
  };

  return {
    view: connected && query.error === null ? current : null,
    connected,
    environmentLabel: environment?.label ?? null,
    canManage,
    readError: query.isPending ? null : query.error,
    retry: query.refresh,
    saveError,
    change,
  };
}
