import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  GUEST_SHARE_ACTION_LABELS,
  guestShareActionId,
  guestShareExpiresIn,
  guestShareLabel,
  parseGuestShareActionId,
} from "@t3tools/client-runtime/state/guest-share";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage, ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useMemo, useState, useSyncExternalStore } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { type MenuItem, MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert } from "../../ui/uikit.ts";
import {
  GUEST_SHARE_ACTION_ICONS,
  runGuestShareAction,
  useGuestShareView,
} from "./guestShareActions.ts";
import { GuestShareIcons, guestShareColor } from "./GuestShareSign.tsx";
import { useCanShareWithGuest, useGuestSharingPaused } from "./ThreadGuestShareScreen.tsx";
import { GuestMessageName, guestPendingBorderColor } from "./guestMessageStyle.tsx";

const NO_GUEST_SHARE_ATOM = Atom.make<ThreadGuestShare | null>(null);

function guestShareAtom(ref: ScopedThreadRef) {
  let previous: ThreadGuestShare | null = null;
  return Atom.make((get) => {
    const next =
      get(environmentThreadDetails.quietThreadAtom(ref))?.projection.thread.guestShare ?? null;
    if (next === previous) return previous;
    if (JSON.stringify(next) !== JSON.stringify(previous)) previous = next;
    return previous;
  });
}

export function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  const shareAtom = useMemo(
    () => (threadRef === null ? NO_GUEST_SHARE_ATOM : guestShareAtom(threadRef)),
    [threadRef],
  );
  return useAtomValue(shareAtom);
}

function alertOnFailure(failureTitle: string, result: AtomCommandResult<unknown, unknown>) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    alert(failureTitle, errorDisplayMessage(error, mNow) ?? mNow(msg("Try again.")));
  }
}

/**
 * apps/mobile's ThreadGuestShareBar: what the thread's guest share is, above the composer, with a
 * menu that ends or replaces it.
 */
export function ThreadGuestShareBar(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperateThread: boolean;
}) {
  const { threadRef } = props;
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const share = useThreadGuestShare(threadRef);
  const view = useGuestShareView(threadRef.environmentId, share);
  const paused = useGuestSharingPaused(threadRef.environmentId);
  const canShare = useCanShareWithGuest(threadRef.environmentId);
  const nowMs = Date.parse(
    `${useSyncExternalStore(minuteTick.subscribe, minuteTick.getSnapshot, minuteTick.getSnapshot)}:00Z`,
  );
  if (share === null || view === null) return null;
  const label = m(guestShareLabel(view));
  const ended = view.status === "ended";
  const expiresIn = ended
    ? null
    : guestShareExpiresIn(threadRef.environmentId, Date.parse(share.expiresAt), nowMs, m);
  const items: MenuItem[] = [
    ...(props.canOperateThread
      ? view.actions.map((action) => ({
          id: guestShareActionId(action, view.shareId),
          title: m(GUEST_SHARE_ACTION_LABELS[action]),
          group: "",
          on: false,
          systemImage: GUEST_SHARE_ACTION_ICONS[action],
          destructive: action !== "revoke-guest-link",
        }))
      : []),
    ...(canShare
      ? [
          {
            id: "share-guest",
            title: m(msg("Create a new link…")),
            group: "",
            on: false,
            systemImage: "person.badge.plus",
          },
        ]
      : []),
  ];
  const pausedNote =
    paused && !ended
      ? m(
          msg(
            "Paused: guests see nothing while Guest links are off. Turn them on in Settings > Labs on your computer.",
          ),
        )
      : null;

  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        minHeight: items.length === 0 ? 0 : 44,
        paddingLeft: 4,
        paddingRight: 4,
        paddingBottom: 4,
      }}
    >
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <GuestShareIcons view={view} size={12} color={guestShareColor(view, theme)} />
          <Text
            fontSize={12}
            color={theme.muted}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flex: 1, minWidth: 0 }}
          >
            {expiresIn === null ? label : `${label} · ${expiresIn}`}
          </Text>
        </View>
        {pausedNote === null ? null : (
          <Text fontSize={12} color={theme.request} numberOfLines={0}>
            {pausedNote}
          </Text>
        )}
      </View>
      {items.length === 0 ? null : (
        <>
          <Icon name="ellipsis" size={16} color={theme.muted} />
          <MenuOverlay
            items={items}
            accessibilityTitle={[m(msg`Guest access: ${{ label }}`), expiresIn, pausedNote]
              .filter((line) => line !== null)
              .join(", ")}
            onSelect={(id) => {
              if (id === "share-guest") {
                navigation.push("ThreadGuestShare", threadRef);
                return;
              }
              const chosen = parseGuestShareActionId(id);
              if (chosen) void runGuestShareAction(threadRef, chosen.shownShareId, chosen.action);
            }}
          />
        </>
      )}
    </View>
  );
}

/**
 * apps/mobile's ThreadGuestPendingMessage: one guest message waiting at the end of the feed until
 * the owner sends or dismisses it.
 */
export function ThreadGuestPendingMessage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly guestName: string;
  readonly message: ThreadGuestMessage;
  readonly renderAttachments: (attachments: ReadonlyArray<ChatAttachment>) => ReactNode;
}) {
  const { threadRef, guestName, message } = props;
  const theme = useTheme();
  const m = useMessages();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const [busy, setBusy] = useState(false);

  const resolve = async (decision: "send" | "dismiss") => {
    if (busy) return;
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.resolveGuestMessage,
      {
        environmentId: threadRef.environmentId,
        input: {
          threadId: threadRef.threadId,
          guestMessageId: message.id,
          decision,
          creationSource: "mobile",
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    alertOnFailure(
      decision === "send"
        ? mNow(msg("Could not send guest message"))
        : mNow(msg("Could not dismiss guest message")),
      result,
    );
  };

  return (
    <View
      layout={{
        paddingLeft: 56,
        paddingRight: 16,
        paddingTop: 8,
        paddingBottom: 16,
        alignItems: "flex-end",
        gap: 6,
      }}
    >
      <GuestMessageName name={guestName} />
      <View
        layout={{
          gap: 8,
          paddingLeft: 14,
          paddingRight: 14,
          paddingTop: 10,
          paddingBottom: 10,
          borderWidth: 1,
        }}
        style={{
          borderColor: guestPendingBorderColor(theme.appearance),
          cornerRadius: 20,
        }}
      >
        {message.text ? (
          <Text fontSize={16} lineHeight={22} color={theme.foreground}>
            {message.text}
          </Text>
        ) : null}
        {props.renderAttachments(message.attachments ?? [])}
      </View>
      {canOperate ? (
        <View layout={{ flexDirection: "row", gap: 8 }}>
          <Button
            label={m(msg("Dismiss"))}
            tone="secondary"
            compact
            disabled={busy}
            onPress={() => void resolve("dismiss")}
          />
          <Button
            label={m(msg({ context: "verb, button" })`Send`)}
            tone="primary"
            compact
            disabled={busy}
            onPress={() => void resolve("send")}
          />
        </View>
      ) : null}
    </View>
  );
}
