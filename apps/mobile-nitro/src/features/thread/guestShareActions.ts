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
import { msg } from "gt-i18n";
import { useSyncExternalStore } from "react";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";
import { alert, confirm } from "../../ui/uikit.ts";

// apps/mobile's guestShareActions.

export const GUEST_SHARE_ACTION_ICONS: Record<GuestShareAction, string> = {
  "revoke-guest-link": "slash.circle",
  "remove-guest": "person.fill.xmark",
  "clear-guest": "xmark",
};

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

/** Asks before what can't be undone. True when the user agreed or there was nothing to ask. */
async function confirmGuestShareAction(
  action: GuestShareAction,
  input: Parameters<typeof guestShareQuestion>[1],
): Promise<boolean> {
  const question = guestShareQuestion(action, input);
  if (question === null) return true;
  const [title = "", ...lines] = question.map((line) => m(line));
  return confirm({
    title,
    message: lines.join("\n\n"),
    confirmText: m(GUEST_SHARE_CONFIRM_LABELS[action]),
    destructive: true,
  });
}

/** What archiving or deleting these threads takes from guests as of now; empty asks nothing more. */
export const readGuestAccessLoss = (
  action: "archive" | "delete",
  threads: ReadonlyArray<EnvironmentThreadShell>,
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
): Promise<void> {
  const { environmentId, threadId } = threadRef;
  const thread = readThreadShells().find(
    (row) => row.environmentId === environmentId && row.id === threadId,
  );
  if (thread === undefined) return;
  if (
    !guestShareActionApplies(
      action,
      shownShareId,
      readGuestShareView(environmentId, thread.guestShare),
    )
  ) {
    alert(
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
  alert(
    action === "revoke-guest-link"
      ? m(msg("Could not revoke the guest link"))
      : m(msg("Could not remove the guest")),
    errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
  );
}
