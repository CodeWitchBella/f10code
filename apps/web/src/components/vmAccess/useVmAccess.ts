import {
  isVmAccessSaveUnconfirmed,
  mergeVmAccessChange,
  previewVmAccess,
} from "@t3tools/client-runtime/vm-access";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  VmAccessChange,
  VmAccessUpdateInput,
  VmAccessView,
  VmRaisableTaskLimit,
} from "@t3tools/contracts/vm";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useDelayedStatus } from "../../hooks/useDelayedStatus";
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
      /** From `vmAccessChanged`. */
      readonly changed: boolean | undefined;
    }
  | {
      /** Threads that don't exist yet: a draft's, or those a scheduled task starts. */
      readonly kind: "draft" | "task";
      readonly change: VmAccessChange | undefined;
      readonly onChange: (next: VmAccessChange | undefined) => void;
    }
);

/** An existing thread, for what only its id and not its place in the interface matters to. */
export type VmThreadTarget = Pick<
  Extract<VmAccessTarget, { readonly kind: "thread" }>,
  "kind" | "environmentId" | "threadId"
>;

/** The access a target has now and how to change it. `view` is null until the server said it. */
export function useVmAccess(target: VmAccessTarget | VmThreadTarget) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId } = target;
  const environment = useEnvironment(environmentId);
  const connected = environment?.connection.phase === "connected";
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
  const [saveFailure, setSaveFailure] = useState<{
    readonly message: string;
    readonly unconfirmedAt?: number;
  } | null>(null);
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
    setSaveFailure(null);
    if (target.kind !== "thread") {
      target.onChange(mergeVmAccessChange(target.change, next));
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
    else if (isVmAccessSaveUnconfirmed(result.cause)) {
      setSaveFailure({
        message: gt`Couldn't confirm the change. Check it once you're connected again.`,
        unconfirmedAt: Date.now(),
      });
    } else {
      setSaveFailure({
        message: gt`Not saved: ${{ error: formatEnvironmentQueryError(result.cause, m) }}`,
      });
    }
    setSaving((all) => all.filter((entry) => entry !== next));
    return result._tag === "Success";
  };

  return {
    view: connected && query.error === null ? current : null,
    /** Without what is still being saved. */
    savedView: connected && query.error === null ? latest : null,
    connected,
    environmentLabel: environment?.label ?? null,
    canManage,
    readError: query.isPending ? null : query.error,
    retry: query.refresh,
    /** Shown once a save takes a moment: until it lands, the VM still has its old access. */
    saving: useDelayedStatus("vm-access", saving.length > 0 ? true : null) !== null,
    // An answer that came after an unconfirmed save shows what became of it.
    saveError:
      saveFailure?.unconfirmedAt !== undefined && query.dataUpdatedAt > saveFailure.unconfirmedAt
        ? null
        : (saveFailure?.message ?? null),
    /** Whether the server confirmed it. */
    change: (next: VmAccessChange) => change(next),
    /** Takes away a credential given to this VM. Its row stays until the server confirms. */
    removeGiven: (host: string) => change({}, { removeGiven: [host] }),
    /** Ends a raised task limit for the VM and all it shares its limits with. */
    endTaskRaise: (limit: VmRaisableTaskLimit) => change({}, { endTaskRaise: [limit] }),
  };
}
