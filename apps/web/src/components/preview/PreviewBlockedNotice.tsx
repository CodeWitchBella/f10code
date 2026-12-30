import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VmPageBlockedHost, VmState } from "@t3tools/contracts/vm";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useState } from "react";

import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentQuerySelector } from "~/state/query";

import { PageBlockedNotice } from "../vmAccess/PageBlockedNotice";

const NONE: ReadonlyArray<VmPageBlockedHost> = [];

const selectBlocked = (state: AsyncResult.AsyncResult<VmState, unknown>) =>
  AsyncResult.getOrElse(state, () => null)?.previewBlocked ?? NONE;

// Outside the component, so that a dismissed notice stays away when the panel opens again.
const dismissed = new Map<string, ReadonlySet<string>>();

/** Below a VM thread's browser: the hosts its pages were refused, until dismissed. */
export function PreviewBlockedNotice({
  threadRef,
  onAllowed,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onAllowed: () => void;
}) {
  const blocked = useEnvironmentQuerySelector(
    orchestrationEnvironment.vmState({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId },
    }),
    selectBlocked,
  );
  const key = scopedThreadKey(threadRef);
  const [, setDismissals] = useState(0);
  const gone = dismissed.get(key);
  if (blocked.every(({ hostname }) => gone?.has(hostname))) return null;
  return (
    <PageBlockedNotice
      threadRef={threadRef}
      blockedHosts={blocked}
      onAllowed={onAllowed}
      onDismiss={() => {
        dismissed.set(key, new Set([...(gone ?? []), ...blocked.map(({ hostname }) => hostname)]));
        setDismissals((count) => count + 1);
      }}
      className="shrink-0 border-border border-t px-3 py-2"
    />
  );
}
