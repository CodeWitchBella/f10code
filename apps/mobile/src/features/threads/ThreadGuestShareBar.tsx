import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { useNavigation } from "@react-navigation/native";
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
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadGuestMessage, ThreadGuestShare } from "@t3tools/contracts/guestShare";
import * as Atom from "effect/reactivity/Atom";
import { type M, useMessages, msg, useGT } from "gt-react-native";
import { type ReactNode, useMemo, useState } from "react";
import { View } from "react-native";

import { Button } from "../../components/ui/Button";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useNowMinuteMs } from "../../lib/clock";
import { useEnvironmentScope } from "../../state/session";
import { environmentThreadDetails, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  GUEST_SHARE_ACTION_ICONS,
  runGuestShareAction,
  useGuestShareView,
} from "./guestShareActions";
import { GuestShareIcons } from "./GuestShareSign";
import { useCanShareWithGuest, useGuestSharingPaused } from "./useCanShareWithGuest";
import { GUEST_PENDING_BUBBLE_CLASS_NAME, GuestMessageName } from "./guestMessageStyle";

const NO_GUEST_SHARE_ATOM = Atom.make<ThreadGuestShare | null>(null);

function guestShareAtom(ref: ScopedThreadRef) {
  let previous: ThreadGuestShare | null = null;
  return Atom.make((get) => {
    const next =
      get(environmentThreadDetails.quietThreadAtom(ref))?.projection.thread.guestShare ?? null;
    // The thread record is replaced on unrelated updates; only share changes matter here.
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

function alertOnFailure(failureTitle: string, result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(failureTitle, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
  }
}

/**
 * What the thread's guest share is, above the composer, with a menu that ends or replaces it.
 * Waiting messages show in the feed, see `ThreadGuestPendingMessage`.
 */
export function ThreadGuestShareBar(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly canOperateThread: boolean;
}) {
  const share = useThreadGuestShare(props.threadRef);
  if (props.threadRef === null || share === null) return null;
  return (
    <GuestShareStatus
      threadRef={props.threadRef}
      share={share}
      canOperateThread={props.canOperateThread}
    />
  );
}

function GuestShareStatus(props: {
  readonly threadRef: ScopedThreadRef;
  readonly share: ThreadGuestShare;
  readonly canOperateThread: boolean;
}) {
  const { threadRef, share } = props;
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const view = useGuestShareView(threadRef.environmentId, share);
  const paused = useGuestSharingPaused(threadRef.environmentId);
  const canShare = useCanShareWithGuest(threadRef.environmentId);
  const nowMs = useNowMinuteMs();
  if (view === null) return null;
  const label = m(guestShareLabel(view));
  const ended = view.status === "ended";
  const expiresIn = ended
    ? null
    : guestShareExpiresIn(threadRef.environmentId, Date.parse(share.expiresAt), nowMs, m);
  const actions: MenuAction[] = [
    ...(props.canOperateThread
      ? view.actions.map((action) => ({
          id: guestShareActionId(action, view.shareId),
          title: m(GUEST_SHARE_ACTION_LABELS[action]),
          image: GUEST_SHARE_ACTION_ICONS[action],
          attributes: { destructive: action !== "revoke-guest-link" },
        }))
      : []),
    ...(canShare
      ? [{ id: "share-guest", title: gt`Create a new link…`, image: "person.badge.plus" }]
      : []),
  ];
  const pausedNote =
    paused && !ended
      ? gt`Paused: guests see nothing while Guest links are off. Turn them on in Settings > Labs on your computer.`
      : null;
  const summary = (
    <View className="min-w-0 flex-1 gap-0.5">
      <View className="flex-row items-center gap-1.5">
        <GuestShareIcons view={view} size={12} />
        <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
          {expiresIn === null ? label : `${label} · ${expiresIn}`}
        </Text>
      </View>
      {pausedNote === null ? null : (
        <Text className="text-xs text-warning-foreground">{pausedNote}</Text>
      )}
    </View>
  );
  if (actions.length === 0) return <View className="flex-row px-4 pb-2">{summary}</View>;
  return (
    <Menu
      accessibilityLabel={[gt`Guest access: ${{ label }}`, expiresIn, pausedNote]
        .filter((line) => line !== null)
        .join(", ")}
      accessibilityRole="button"
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "share-guest") {
          navigation.navigate("ThreadGuestShare", threadRef);
          return;
        }
        const chosen = parseGuestShareActionId(nativeEvent.event);
        if (chosen) void runGuestShareAction(threadRef, chosen.shownShareId, chosen.action);
      }}
    >
      <View className="min-h-11 flex-row items-center gap-2 px-4 pb-1">
        {summary}
        <SymbolView name="ellipsis" size={16} tintColorClassName="accent-foreground-muted" />
      </View>
    </Menu>
  );
}

/**
 * One guest message waiting at the end of the feed until the owner sends or dismisses it. Sent
 * ones then show in the feed as user messages with the guest's name.
 */
export function ThreadGuestPendingMessage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly guestName: string;
  readonly message: ThreadGuestMessage;
  readonly bubbleMaxWidth: number | `${number}%`;
  /** The feed's own attachment rendering, so the owner sees the files before Send. */
  readonly renderAttachments: (attachments: ReadonlyArray<ChatAttachment>) => ReactNode;
}) {
  const m = useMessages();
  const { threadRef, guestName, message } = props;
  const gt = useGT();
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const resolveGuestMessage = useAtomCommand(
    threadEnvironment.resolveGuestMessage,
    "resolve guest message",
  );
  // One request at a time: a second tap while the first is in flight would double-send.
  const [busy, setBusy] = useState(false);

  const resolve = async (decision: "send" | "dismiss") => {
    if (busy) return;
    setBusy(true);
    const result = await resolveGuestMessage({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        guestMessageId: message.id,
        decision,
        creationSource: "mobile",
      },
    });
    setBusy(false);
    alertOnFailure(
      decision === "send" ? gt`Could not send guest message` : gt`Could not dismiss guest message`,
      result,
      m,
    );
  };

  return (
    <View className="items-end pb-5">
      <GuestMessageName name={guestName} />
      <View className={GUEST_PENDING_BUBBLE_CLASS_NAME} style={{ maxWidth: props.bubbleMaxWidth }}>
        {message.text ? (
          <Text selectable className="text-base text-foreground">
            {message.text}
          </Text>
        ) : null}
        {props.renderAttachments(message.attachments ?? [])}
      </View>
      {canOperate ? (
        <View className="mt-1.5 flex-row gap-2">
          <Button
            label={gt`Dismiss`}
            tone="secondary"
            accessibilityLabel={gt`Dismiss message from ${{ guestName }}`}
            disabled={busy}
            onPress={() => void resolve("dismiss")}
          />
          <Button
            label={gt({ context: "verb, button" })`Send`}
            tone="primary"
            accessibilityLabel={gt`Send message from ${{ guestName }}`}
            disabled={busy}
            onPress={() => void resolve("send")}
          />
        </View>
      ) : null}
    </View>
  );
}
