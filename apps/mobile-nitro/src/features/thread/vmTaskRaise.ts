import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { vmTaskRaiseRows } from "@t3tools/client-runtime/vm-task-limit-request";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { orchestrationEnvironment } from "../../state/orchestration.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { alert, showAlert } from "../../ui/uikit.ts";

const readAccess = ({ environmentId, threadId }: ScopedThreadRef) => {
  const access = orchestrationEnvironment.vmAccess({ environmentId, input: { threadId } });
  return Effect.runPromise(
    Effect.scoped(
      AtomRegistry.mount(appAtomRegistry, access).pipe(
        Effect.andThen(AtomRegistry.getResult(appAtomRegistry, access)),
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    ),
  );
};

/** Shows the task limits the user raised for a thread's VM, each with a button that ends it. */
export async function showVmTaskRaise(threadRef: ScopedThreadRef): Promise<void> {
  const title = m(msg("Raised task limits"));
  const view = await readAccess(threadRef);
  if (view === null) {
    alert(title, m(msg("Couldn't read this VM's task limits. Try again once you're connected.")));
    return;
  }
  const rows = vmTaskRaiseRows(view, m);
  if (rows.length === 0) {
    alert(title, m(msg("None is raised for this VM. The project's settings apply.")));
    return;
  }
  const picked = await showAlert(
    title,
    rows.map((row) => `${row.name}: ${row.value}\n${row.detail}`).join("\n\n"),
    [
      { title: m(msg("Close")), style: "cancel" },
      ...rows.map((row) => ({ title: row.end, style: "default" as const })),
    ],
  );
  const row = rows[picked - 1];
  if (row === undefined) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    orchestrationEnvironment.updateVmAccess,
    {
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, change: {}, endTaskRaise: [row.limit] },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    alert(
      title,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Couldn't end it. Try again.")),
    );
  }
}
