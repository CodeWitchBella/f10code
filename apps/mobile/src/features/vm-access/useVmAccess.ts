import { useAtomValue } from "@effect/atom-react";
import { isVmAccessSaveUnconfirmed, previewVmAccess } from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  VmAccessChange,
  VmAccessUpdateInput,
  VmAccessView,
  VmRaisableTaskLimit,
} from "@t3tools/contracts/vm";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { useDelayedStatus } from "../../lib/useDelayedStatus";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentPresentation } from "../../state/presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";

export type VmAccessTarget = {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
} & (
  | {
      readonly kind: "thread";
      readonly threadId: ThreadId;
      /** From `vmAccessChanged`. */
      readonly changed: boolean | undefined;
    }
  | {
      /** Threads that don't exist yet: a draft's, or those a scheduled task starts. */
      readonly kind: "draft" | "task";
      readonly change: VmAccessChange | undefined;
      /** Merges a change into the stored choices. */
      readonly onChange: (change: VmAccessChange) => void;
    }
);

/** An existing thread, for what only its id and not its place in the app matters to. */
export type VmThreadTarget = Pick<
  Extract<VmAccessTarget, { readonly kind: "thread" }>,
  "kind" | "environmentId" | "threadId"
>;

/** The access a target has now and how to change it. `view` is null until the server said it. */
export function useVmAccess(target: VmAccessTarget | VmThreadTarget) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = target;
  const { presentation } = useEnvironmentPresentation(environmentId);
  const connected = presentation?.connection.phase === "connected";
  const canManage = useAtomValue(
    orchestrationEnvironment.updateVmAccess.permissionAtom(environmentId),
  );
  const chosen = target.kind === "thread" ? undefined : target.change;
  const input =
    target.kind === "thread"
      ? { threadId: target.threadId }
      : { projectId: target.projectId, ...(chosen === undefined ? {} : { change: chosen }) };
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
  // A draft asks again with each change; its last answer stands in until the next one.
  const [answered, setAnswered] = useState<VmAccessView | null>(null);
  if (query.data !== null && query.data !== answered) setAnswered(query.data);

  // After a reconnect there is no answer yet, and a save from before it may be outdated.
  const latest =
    query.data !== null && saved !== null && saved.at >= query.dataUpdatedAt
      ? saved.view
      : query.data;
  const current =
    target.kind !== "thread"
      ? (query.data ??
        (answered === null ? null : previewVmAccess(answered, { ...chosen, reset: true })))
      : latest === null
        ? null
        : saving.reduce(previewVmAccess, latest);

  const change = async (
    next: VmAccessChange,
    /** What isn't a choice over the project's settings, and shows once the server confirms. */
    given: Pick<VmAccessUpdateInput, "removeGiven" | "endTaskRaise"> = {},
  ) => {
    if (target.kind !== "thread") {
      target.onChange(next);
      return true;
    }
    setSaving((all) => [...all, next]);
    const result = await updateAccess({
      environmentId,
      input: {
        threadId: target.threadId,
        change: next,
        ...given,
      },
    });
    if (result._tag === "Success") setSaved({ view: result.value, at: Date.now() });
    // A dialog, so it is seen after leaving the screen too: the switch had already moved.
    else if (isVmAccessSaveUnconfirmed(result.cause)) {
      Dialog.alert(
        gt`Access may not be saved`,
        gt`Couldn't confirm the change. Check it once you're connected again.`,
      );
    } else Dialog.alert(gt`Access not saved`, formatEnvironmentQueryError(result.cause, m));
    setSaving((all) => all.filter((entry) => entry !== next));
    return result._tag === "Success";
  };

  return {
    view: connected && query.error === null ? current : null,
    /** Without what is still being saved. */
    savedView: connected && query.error === null ? latest : null,
    connected,
    environmentLabel: presentation?.entry.target.label ?? null,
    canManage,
    readError: query.isPending ? null : query.error,
    retry: query.refresh,
    /** Whether the server confirmed it. */
    change: (next: VmAccessChange) => change(next),
    /** Takes away a credential given to this VM. Its row stays until the server confirms. */
    removeGiven: (host: string) => change({}, { removeGiven: [host] }),
    /** Ends a raised task limit for the VM and all it shares its limits with. */
    endTaskRaise: (limit: VmRaisableTaskLimit) => change({}, { endTaskRaise: [limit] }),
    /** Shown once a save takes a moment: until it lands, the VM still has its old access. */
    saving: useDelayedStatus("vm-access", saving.length > 0 ? true : null) !== null,
  };
}
