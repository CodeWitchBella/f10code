import { useMessages, msg, plural, part } from "gt-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { FORCE_STOP_SHARED_VM } from "@t3tools/client-runtime/vm-access";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useAtomCommand } from "../../state/use-atom-command";
import { toastManager } from "../ui/toast";
import { threadSharesVm } from "./threadVm";

/** Force stop for an agent that no longer answers Stop; shared by every place that offers it. */
export function useForceStopThread(environmentId: EnvironmentId) {
  const m = useMessages();
  const forceStop = useAtomCommand(orchestrationEnvironment.forceStopThread);
  const permitted = useAtomValue(
    orchestrationEnvironment.forceStopThread.permissionAtom(environmentId),
  );
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.threadForceStop === true;
  const canForceStop = permitted && supported;
  /** Dialogs queue, so a second click would ask again once the first is answered. */
  const askingRef = useRef(false);
  const [stoppingThreadId, setStoppingThreadId] = useState<ThreadId | null>(null);
  /** Pass the run that ignored Stop, so a Force stop left open cannot hit a newer run. */
  const forceStopThread = async (threadId: ThreadId, runId?: RunId) => {
    if (!canForceStop || stoppingThreadId !== null || askingRef.current) return;
    askingRef.current = true;
    const shared = await threadSharesVm({ environmentId, threadId });
    const confirmed =
      shared === true
        ? await requestConfirmDialog(
            [m(msg("Force stop the agent?")), m(FORCE_STOP_SHARED_VM)].join("\n"),
            { variant: "destructive" },
          )
        : shared === false;
    askingRef.current = false;
    if (confirmed !== true) return;
    setStoppingThreadId(threadId);
    const result = await forceStop({
      environmentId,
      input: runId === undefined ? { threadId } : { threadId, runId },
    });
    setStoppingThreadId(null);
    if (result._tag === "Failure") {
      if (isAtomCommandInterrupted(result)) return;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Could not force stop the agent")),
        description: thrownErrorMessage(error, m) ?? undefined,
      });
      return;
    }
    const others = result.value.sharedWithThreadIds.length;
    if (result.value.outcome === "releasing") {
      toastManager.add({
        type: "info",
        title: m(msg("Turn stopped; the agent is still shutting down")),
      });
    }
    if (result.value.outcome === "shared") {
      toastManager.add({
        type: "info",
        title: m(msg("Turn stopped; the agent process kept running")),
        description: m(
          msg`${plural(
            { others },
            {
              "=0": "It is shared with other working threads. Stop those to free it.",
              one: part`It is shared with ${{ others }} working thread. Stop that thread to free it.`,
              other: part`It is shared with ${{ others }} working threads. Stop those to free it.`,
            },
          )}`,
        ),
      });
    }
  };
  return { canForceStop, stoppingThreadId, forceStopThread };
}
