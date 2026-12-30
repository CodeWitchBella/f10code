import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type GuestShareAction,
  guestAccessLoss,
  guestShareActionApplies,
  guestShareEnded,
  guestShareQuestion,
  guestShareView,
  readGuestShareView,
} from "@t3tools/client-runtime/state/guest-share";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  settlePromise,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestShareSummary } from "@t3tools/contracts/guestShare";
import { getMessages, msg } from "gt-react";
import { useSyncExternalStore } from "react";

import { readLocalApi } from "../../localApi";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { readThreadShell, readThreadShells } from "../../state/entities";
import { threadEnvironment } from "../../state/threads";
import { stackedThreadToast, toastManager } from "../ui/toast";

/** What a share is now; it turns into an ended one by itself. */
export function useGuestShareView(
  environmentId: EnvironmentId,
  share: ThreadGuestShareSummary | null | undefined,
) {
  const ended = guestShareEnded(environmentId, share);
  return guestShareView(share, useSyncExternalStore(ended.subscribe, ended.getSnapshot));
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

/** What archiving or deleting these threads takes from guests as of now; null asks nothing more. */
export const readGuestAccessLoss = (
  action: "archive" | "delete",
  threadRefs: ReadonlyArray<ScopedThreadRef>,
) =>
  guestAccessLoss(
    action,
    threadRefs.flatMap((ref) => readThreadShell(ref) ?? []),
    readThreadShells(),
  );

/** Asks before archiving where the user wants that, or where a guest would lose something. */
export async function confirmThreadArchive(
  threadRef: ScopedThreadRef,
  title: string,
  alwaysAsk: boolean,
): Promise<boolean> {
  const guestLoss = readGuestAccessLoss("archive", [threadRef]);
  if (!alwaysAsk && guestLoss === null) return true;
  const api = readLocalApi();
  if (!api) return false;
  const m = await getMessages();
  const confirmed = await settlePromise(() =>
    api.dialogs.confirm(
      [msg`Archive thread "${{ title }}"?`, ...(guestLoss ?? [])].map((line) => m(line)).join("\n"),
      guestLoss === null ? undefined : { variant: "destructive" },
    ),
  );
  return confirmed._tag === "Success" && confirmed.value;
}

/**
 * Revoke guest link, Remove guest and Clear, from every menu that acts on a thread. `shownShareId`
 * is the share the menu showed.
 */
export async function runGuestShareAction(
  threadRef: ScopedThreadRef,
  shownShareId: GuestShareId,
  action: GuestShareAction,
) {
  const thread = readThreadShell(threadRef);
  const share = thread?.guestShare;
  if (!thread || !share) return;
  if (
    !guestShareActionApplies(
      action,
      shownShareId,
      readGuestShareView(threadRef.environmentId, share),
    )
  ) {
    const m = await getMessages();
    toastManager.add({
      type: "info",
      title: m(msg("Nothing was changed")),
      description: m(msg("The thread's guest link changed while the menu was open.")),
    });
    return;
  }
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
