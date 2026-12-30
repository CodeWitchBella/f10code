import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  GUEST_SHARE_ACTION_LABELS,
  guestShareExpiresIn,
} from "@t3tools/client-runtime/state/guest-share";
import type { AuthGuest } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, useMessages } from "gt-react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useNowMinuteMs } from "../../lib/clock";
import { authEnvironment } from "../../state/auth";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { confirmGuestShareAction } from "../threads/guestShareActions";
import { useGuestSharingPaused } from "../threads/useCanShareWithGuest";
import { SettingsSection } from "./components/SettingsSection";

interface GuestsSectionProps {
  readonly environmentId: EnvironmentId;
  readonly canWrite: boolean;
  /** The key of the change under way on this page. */
  readonly pending: string | null;
  /** Runs a change, and says under `failureTitle` why it did not work or was not saved. */
  readonly run: (
    key: string,
    action: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
    failureTitle: string,
  ) => Promise<void>;
}

/** The guests the environment's gateway lets in, and the guest links that are still open. */
export function EnvironmentGuestsSection(
  props: GuestsSectionProps & { readonly guests: ReadonlyArray<AuthGuest> },
) {
  const gt = useGT();
  const { environmentId, guests, ...row } = props;
  const sharingEnabled = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.settings.guestSharingEnabled === true,
  );
  const paused = useGuestSharingPaused(environmentId);
  if (guests.length === 0 && !sharingEnabled) return null;
  return (
    <SettingsSection
      title={gt`Guests`}
      footer={gt`People who joined one thread with a guest link, and the links still open. Access ends 24 hours after a link was made.`}
    >
      {paused ? (
        <Text className="p-4 text-sm text-warning-foreground">
          {gt`Paused: guests see nothing while Guest links are off. Turn them on in Settings > Labs on your computer.`}
        </Text>
      ) : null}
      {guests.map((guest) => (
        <GuestRow key={guest.shareId} {...row} environmentId={environmentId} guest={guest} />
      ))}
      {guests.length === 0 ? (
        <Text className="p-4 text-sm text-foreground-muted">
          <T>No guests or open guest links. Share a thread from its menu.</T>
        </Text>
      ) : null}
    </SettingsSection>
  );
}

function GuestRow(props: GuestsSectionProps & { readonly guest: AuthGuest }) {
  const gt = useGT();
  const m = useMessages();
  const { environmentId, guest, run } = props;
  const nowMs = useNowMinuteMs();
  const thread = useAtomValue(
    environmentThreadShells.threadShellsAtom,
    (threads) =>
      threads.find(
        (candidate) =>
          candidate.environmentId === environmentId && candidate.guestShare?.id === guest.shareId,
      ) ?? null,
  );
  const hiddenThreads = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const threadTitle =
    thread === null || hiddenThreads.has(threadKey(scopeThreadRef(environmentId, thread.id)))
      ? null
      : thread.title;
  const revokeGuest = useAtomCommand(authEnvironment.revokeGuest, { reportFailure: false });
  const revokeGuestLink = useAtomCommand(authEnvironment.revokeGuestLink, {
    reportFailure: false,
  });
  const joined = guest.browsers.length;
  const connected = guest.browsers.filter((browser) => browser.connected).length;
  const guestName = thread?.guestShare?.guestName ?? null;
  const name = guestName ?? (joined > 0 ? gt`Guest` : gt`Guest link`);
  const browsers =
    joined === 0
      ? gt`Nobody has joined`
      : gt`${plural(
          { count: joined },
          {
            one: part`${{ count: joined }} browser, ${{ connected }} connected`,
            other: part`${{ count: joined }} browsers, ${{ connected }} connected`,
          },
        )}`;
  const state = [
    guest.linkOpen ? gt`Link open` : gt`Link closed`,
    browsers,
    guestShareExpiresIn(environmentId, DateTime.toEpochMillis(guest.expiresAt), nowMs, m),
  ].join(" · ");
  const description =
    threadTitle === null ? state : `${state}\n${gt`Thread: ${{ title: threadTitle }}`}`;

  const revokeLink = () =>
    void run(
      `guest:${guest.shareId}`,
      () => revokeGuestLink({ environmentId, input: { shareId: guest.shareId } }),
      gt`Could not revoke the guest link`,
    );
  const remove = async () => {
    const agreed = await confirmGuestShareAction("remove-guest", {
      guestName,
      waitingMessages: thread?.pendingGuestMessageCount ?? 0,
    });
    if (!agreed) return;
    await run(
      `guest:${guest.shareId}`,
      () =>
        revokeGuest({
          environmentId,
          input: { shareId: guest.shareId, threadId: thread?.id ?? null },
        }),
      gt`Could not remove the guest`,
    );
  };
  const actions = [
    ...(guest.linkOpen ? [{ text: gt`Revoke link`, onPress: revokeLink }] : []),
    ...(joined > 0
      ? [
          {
            text: m(GUEST_SHARE_ACTION_LABELS["remove-guest"]),
            style: "destructive" as const,
            onPress: () => void remove(),
          },
        ]
      : []),
  ];

  return (
    <SettingsActionRow
      icon={joined > 0 ? "person" : "link"}
      label={name}
      description={description}
      disabled={!props.canWrite || props.pending !== null || actions.length === 0}
      loading={props.pending === `guest:${guest.shareId}`}
      onPress={() =>
        Dialog.alert(name, description, [...actions, { text: gt`Cancel`, style: "cancel" }], {
          cancelable: true,
        })
      }
    />
  );
}
