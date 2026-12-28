import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type GuestShareAction,
  guestShareQuestion,
  guestShareView,
} from "@t3tools/client-runtime/state/guest-share";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef, ThreadGuestShareSummary } from "@t3tools/contracts";
import { getMessages, msg } from "gt-react";

import { useDeadlinePassed } from "../../hooks/useDeadline";
import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** What a share is now; it turns into an ended one by itself. */
export function useGuestShareView(share: ThreadGuestShareSummary | null | undefined) {
  const ended = useDeadlinePassed(share == null ? null : Date.parse(share.expiresAt));
  return guestShareView(share, ended ? Infinity : -Infinity);
}

/** Asks before what can't be undone. True when the user agreed or there was nothing to ask. */
export async function confirmGuestShareAction(
  action: GuestShareAction,
  input: Parameters<typeof guestShareQuestion>[1],
): Promise<boolean> {
  const question = guestShareQuestion(action, input);
  if (question === null) return true;
  const api = readLocalApi();
  if (!api) return false;
  const m = await getMessages();
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(question.map((line) => m(line)).join("\n"), { variant: "destructive" }),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

/** Revoke guest link, Remove guest and Clear, from every menu that acts on a thread. */
export async function runGuestShareAction(threadRef: ScopedThreadRef, action: GuestShareAction) {
  const thread = readThreadShell(threadRef);
  const share = thread?.guestShare;
  if (!thread || !share) return;
  const agreed = await confirmGuestShareAction(action, {
    guestName: share.guestName,
    waitingMessages: thread.pendingGuestMessageCount ?? 0,
  });
  if (!agreed) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    action === "revoke-guest-link"
      ? threadEnvironment.closeGuestShareLink
      : threadEnvironment.closeGuestShare,
    {
      environmentId: threadRef.environmentId,
      // The share the user was asked about: a link made meanwhile stays.
      input: { threadId: threadRef.threadId, shareId: share.id },
    },
    { reportFailure: false },
  );
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  const m = await getMessages();
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title:
        action === "revoke-guest-link"
          ? m(msg("Could not revoke the guest link"))
          : m(msg("Could not remove the guest")),
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
    }),
  );
}
