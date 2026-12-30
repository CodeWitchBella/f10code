import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type GuestShareAction,
  GUEST_SHARE_CONFIRM_LABELS,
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
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestShareSummary } from "@t3tools/contracts/guestShare";
import { getMessages, type M, msg } from "gt-react-native";
import { useSyncExternalStore } from "react";

import * as Dialog from "../../components/ui/Dialog";
import type { AppSymbolName } from "../../components/ui/AppSymbol";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

export const GUEST_SHARE_ACTION_ICONS = {
  "revoke-guest-link": "link.broken",
  "remove-guest": "person.badge.minus",
  "clear-guest": "link.broken",
} satisfies Record<GuestShareAction, AppSymbolName>;

/** What a share is now; it turns into an ended one by itself. */
export function useGuestShareView(
  environmentId: EnvironmentId | null,
  share: ThreadGuestShareSummary | null | undefined,
) {
  const ended = guestShareEnded(environmentId, share);
  return guestShareView(
    share,
    useSyncExternalStore(ended.subscribe, ended.getSnapshot, ended.getSnapshot),
  );
}

const readThreadShells = () => appAtomRegistry.get(environmentThreadShells.threadShellsAtom);

/** A destructive question. False when the user dismissed it or another dialog replaced it. */
export const confirmDestructive = (request: {
  readonly title: string;
  readonly message?: string;
  readonly confirmText: string;
}) =>
  new Promise<boolean>((resolve) => {
    void Dialog.confirm({
      ...request,
      destructive: true,
      onConfirm: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });

/** Asks before what can't be undone. True when the user agreed or there was nothing to ask. */
export async function confirmGuestShareAction(
  action: GuestShareAction,
  input: Parameters<typeof guestShareQuestion>[1],
): Promise<boolean> {
  const question = guestShareQuestion(action, input);
  if (question === null) return true;
  const m = await getMessages();
  const [title = "", ...lines] = question.map((line) => m(line));
  return confirmDestructive({
    title,
    ...(lines.length > 0 ? { message: lines.join("\n\n") } : {}),
    confirmText: m(GUEST_SHARE_CONFIRM_LABELS[action]),
  });
}

/** What archiving or deleting these threads takes from guests as of now; empty asks nothing more. */
export const readGuestAccessLoss = (
  action: "archive" | "delete",
  threads: ReadonlyArray<EnvironmentThreadShell>,
  m: M,
): ReadonlyArray<string> =>
  (guestAccessLoss(action, threads, readThreadShells()) ?? []).map((line) => m(line));

/**
 * Revoke guest link, Remove guest and Clear, from every menu that acts on a thread. `shownShareId`
 * is the share the menu showed.
 */
export async function runGuestShareAction(
  threadRef: ScopedThreadRef,
  shownShareId: GuestShareId,
  action: GuestShareAction,
) {
  const { environmentId, threadId } = threadRef;
  const thread = readThreadShells().find(
    (row) => row.environmentId === environmentId && row.id === threadId,
  );
  if (thread === undefined) return;
  const m = await getMessages();
  if (
    !guestShareActionApplies(
      action,
      shownShareId,
      readGuestShareView(environmentId, thread.guestShare),
    )
  ) {
    Dialog.alert(
      m(msg("Nothing was changed")),
      m(msg("The thread's guest link changed while the menu was open.")),
    );
    return;
  }
  const agreed = await confirmGuestShareAction(action, {
    guestName: thread.guestShare?.guestName ?? null,
    waitingMessages: thread.pendingGuestMessageCount ?? 0,
  });
  if (!agreed) return;
  const result = await runAtomCommand(
    appAtomRegistry,
    action === "revoke-guest-link"
      ? threadEnvironment.closeGuestShareLink
      : threadEnvironment.closeGuestShare,
    // The share the user was asked about: a link made meanwhile stays.
    { environmentId, input: { threadId, shareId: shownShareId } },
    { reportFailure: false },
  );
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
  Dialog.alert(
    action === "revoke-guest-link"
      ? m(msg("Could not revoke the guest link"))
      : m(msg("Could not remove the guest")),
    errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
  );
}
