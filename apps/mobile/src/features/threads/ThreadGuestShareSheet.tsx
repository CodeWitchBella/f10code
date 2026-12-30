import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CREATED_GUEST_LINK_ENDED,
  createdGuestLinkState,
  type GuestShareCreateFailure,
  guestShareCreateFailure,
} from "@t3tools/client-runtime/state/guest-share";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useRef, useState } from "react";
import { Platform, ScrollView, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { confirmDestructive, useGuestShareView } from "./guestShareActions";

const TITLE = msg("Share with guest");
const COPY_FEEDBACK_DURATION_MS = 1200;

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | {
      readonly status: "created";
      readonly url: string;
      readonly shareId: GuestShareId;
      /** The thread's list entry has shown this link. */
      readonly seen: boolean;
      /** The user has it somewhere else, or said they are done with it. */
      readonly kept: boolean;
    }
  | ({ readonly status: "failed" } & GuestShareCreateFailure);

type GuestShareTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadGuestShareSheet({ route }: StaticScreenProps<GuestShareTarget>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;
  // The list has every thread, also one that was never opened, so an active share always shows.
  const thread = useAtomValue(
    environmentThreadShells.threadShellAtom(scopeThreadRef(environmentId, threadId)),
  );
  const current = useGuestShareView(environmentId, thread?.guestShare);
  const messagesWait = (thread?.pendingGuestMessageCount ?? 0) > 0;
  const canCreate = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  const createGuestShare = useAtomCommand(serverEnvironment.createGuestShare, {
    reportFailure: false,
  });
  const [created, setState] = useState<CreateState>({ status: "idle" });
  const link = created.status === "created" ? createdGuestLinkState(created, current) : null;
  if (created.status === "created" && link === "open" && !created.seen) {
    setState({ ...created, seen: true });
  }
  const state: CreateState =
    link === "ended" ? { status: "failed", message: CREATED_GUEST_LINK_ENDED } : created;
  const [copiedAtMs, setCopiedAtMs] = useState<number | null>(null);
  const copyFeedbackEnded = useDeadlinePassed(
    copiedAtMs === null ? null : copiedAtMs + COPY_FEEDBACK_DURATION_MS,
  );
  const copied = copiedAtMs !== null && !copyFeedbackEnded;
  const creating = state.status === "creating";
  const markKept = () =>
    setState((now) => (now.status === "created" ? { ...now, kept: true } : now));

  const done = useRef(false);
  const close = () => navigation.goBack();
  // The link is shown only once, so Back can't lose it, also while it is still being made.
  usePreventRemove(creating || (state.status === "created" && !state.kept), ({ data }) => {
    if (done.current) {
      navigation.dispatch(data.action);
      return;
    }
    if (creating) return;
    void confirmDestructive({
      title: gt`Close without copying the link?`,
      message: gt`This link is shown only once. To get another one, create a new link, which ends this one.`,
      confirmText: gt({ context: "verb, confirms closing a screen" })`Close`,
    }).then((agreed) => {
      if (agreed) navigation.dispatch(data.action);
    });
  });

  const create = async () => {
    setState({ status: "creating" });
    setCopiedAtMs(null);
    const result = await createGuestShare({ environmentId, input: { threadId } });
    if (result._tag === "Success") {
      const { url, share } = result.value;
      setState({ status: "created", url, shareId: share.id, seen: false, kept: false });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "failed", ...guestShareCreateFailure(squashAtomCommandFailure(result)) });
  };

  const copy = async (url: string) => {
    if (!(await tryCopyTextWithHaptic(url, { target: "guest link" }))) {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
      return;
    }
    markKept();
    setCopiedAtMs(Date.now());
  };

  const share = (url: string) => {
    // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
    Share.share(Platform.OS === "ios" ? { url } : { message: url }).then(
      ({ action }) => {
        // Android reports the same for a share the user backed out of.
        if (Platform.OS === "ios" && action === Share.sharedAction) markKept();
      },
      (cause: unknown) => {
        console.error("Failed to share guest link.", cause);
        Dialog.alert(gt`Could not share the link`, gt`Copy it instead.`);
      },
    );
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      <View className="flex-row gap-3">
        <View className="size-10 items-center justify-center rounded-full border border-border bg-card">
          <SymbolView name="person.badge.plus" size={18} tintColorClassName="accent-foreground" />
        </View>
        <Text className="min-w-0 flex-1 text-sm leading-normal text-foreground-secondary">
          <T>
            The guest watches this thread live, including command output and the agent's reasoning.
            Each message they send waits until you send or dismiss it.
          </T>
        </Text>
      </View>
      {state.status === "created" ? (
        <>
          <View className="gap-2">
            <View className="rounded-2xl border border-input-border bg-input px-3.5 py-3">
              <Text
                selectable
                accessibilityLabel={gt`Guest link`}
                numberOfLines={3}
                className="text-sm text-foreground"
              >
                {state.url}
              </Text>
            </View>
            <Text className="px-1 text-sm text-foreground">
              <T>Copy it now: this link is shown only once.</T>
            </Text>
          </View>
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={copied ? gt`Copied` : gt`Copy`}
                icon={copied ? "checkmark" : "doc.on.doc"}
                fullWidth
                onPress={() => void copy(state.url)}
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt`Share`}
                icon="square.and.arrow.up"
                tone="primary"
                fullWidth
                onPress={() => share(state.url)}
              />
            </View>
          </View>
          <GuestLinkTerms />
          <Button
            label={gt({ context: "button that closes the dialog" })`Done`}
            fullWidth
            onPress={() => {
              done.current = true;
              close();
            }}
          />
        </>
      ) : (
        <>
          <GuestLinkTerms />
          {messagesWait ? (
            <Text className="text-sm text-warning-foreground">
              <T>
                Send or dismiss the guest messages that wait in the thread before you create a new
                link.
              </T>
            </Text>
          ) : current === null || current.status === "ended" ? null : (
            <Text className="text-sm text-warning-foreground">
              {current.guestName === null
                ? gt`A new link ends the current one, for everyone who joined with it.`
                : gt`A new link ends the current one, and ${{ guestName: current.guestName }} loses access in every browser.`}
            </Text>
          )}
          {state.status === "failed" ? (
            <View className="gap-1">
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {m(state.message)}
              </Text>
              {state.setup === "access" ? (
                <Button
                  label={gt`Open Settings`}
                  tone="text"
                  onPress={() =>
                    navigation.navigate("SettingsEnvironmentDevices", { environmentId })
                  }
                />
              ) : null}
            </View>
          ) : null}
          <Button
            label={creating ? gt`Creating...` : gt`Create link`}
            tone="primary"
            fullWidth
            loading={creating}
            disabled={!canCreate || messagesWait}
            onPress={() => void create()}
          />
        </>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          presentation="native"
          title={m(TITLE)}
          onClose={close}
          dismissDisabled={creating}
        />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <AppBar title={m(TITLE)} hideBottomBorder onClose={close} closeDisabled={creating} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}

function GuestLinkTerms() {
  return (
    <View className="gap-1">
      <Text className="text-sm text-foreground-muted">
        <T>It works for 24 hours, in several browsers. Then access ends.</T>
      </Text>
      <Text className="text-sm text-foreground-muted">
        <T>Anyone who has the link can join until you revoke it.</T>
      </Text>
    </View>
  );
}
