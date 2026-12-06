import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadStructure } from "@t3tools/client-runtime/state/models";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T, useMessages, Var } from "gt-react";
import { BoxIcon } from "lucide-react";

import { useEnvironmentQuery } from "../../state/query";
import { orchestrationEnvironment } from "../../state/orchestration";
import { environmentThreadDetails } from "../../state/threads";
import { Badge } from "../ui/badge";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { resolveVmStatus } from "../vmIsolation.logic";

// A started run reached its agent, which runs in the VM, so the VM existed then.
const selectRanTurn = (thread: EnvironmentThreadStructure | null) =>
  thread?.projection.runs.some((run) => run.startedAt !== null) ?? false;

/** Marks a VM thread in the header with its VM's live state. Stop VM and Delete VM are in the thread menu. */
export function ThreadVmBadge({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const m = useMessages();
  const state = useEnvironmentQuery(
    orchestrationEnvironment.vmState({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
  ).data;
  const ranTurn = useAtomValue(environmentThreadDetails.quietThreadAtom(threadRef), selectRanTurn);
  const status = resolveVmStatus(state ?? undefined, { ranTurn }, m);
  return (
    <SharedTooltipTrigger
      render={
        <Badge
          size="sm"
          variant={
            status.failure !== null
              ? "error"
              : state?.status === "running"
                ? "success"
                : "secondary"
          }
          data-thread-vm-badge
        />
      }
      label={
        <span className="flex max-w-72 flex-col gap-1">
          <span>{status.description}</span>
          {status.failure !== null ? <span>{status.failure}</span> : null}
        </span>
      }
    >
      <BoxIcon aria-hidden />
      {status.label === null ? (
        <T context="virtual machine">VM</T>
      ) : (
        <T context="virtual machine with its status">
          VM · <Var>{status.label}</Var>
        </T>
      )}
    </SharedTooltipTrigger>
  );
}
