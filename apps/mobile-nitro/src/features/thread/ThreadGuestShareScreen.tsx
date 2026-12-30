import { useAtomValue } from "@effect/atom-react";
import {
  canShareWithGuest,
  CREATED_GUEST_LINK_ENDED,
  createdGuestLinkState,
  type GuestShareCreateFailure,
  guestShareCreateFailure,
  guestSharingPaused,
} from "@t3tools/client-runtime/state/guest-share";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { DetailRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom, useDeadlinePassed } from "../../state/threadList.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, shareUrl } from "../../ui/uikit.ts";
import { useGuestShareView } from "./guestShareActions.ts";

const COPY_FEEDBACK_MS = 1200;

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | {
      readonly status: "created";
      readonly url: string;
      readonly shareId: GuestShareId;
      /** The thread's list entry has shown this link. */
      readonly seen: boolean;
    }
  | ({ readonly status: "failed" } & GuestShareCreateFailure);

/** apps/mobile's useCanShareWithGuest: may create links here, with the Guest links beta on. */
export function useCanShareWithGuest(environmentId: EnvironmentId): boolean {
  const permitted = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  return useAtomValue(environmentServerConfigsAtom, (configs) =>
    canShareWithGuest(permitted, configs.get(environmentId)),
  );
}

/** Guest links are off in Labs: guests stay, but see nothing meanwhile. */
export const useGuestSharingPaused = (environmentId: EnvironmentId): boolean =>
  useAtomValue(environmentServerConfigsAtom, (configs) =>
    guestSharingPaused(configs.get(environmentId)),
  );

/** apps/mobile's ThreadGuestShareSheet: a guest link for the thread, shown once. */
export function ThreadGuestShareScreen() {
  const theme = useTheme();
  const m = useMessages();
  const params = useRoute().params as DetailRoutes["ThreadGuestShare"];
  const { environmentId, threadId } = params;
  const [threadRef] = useState<ScopedThreadRef>(() => ({ environmentId, threadId }));
  // The list has every thread, also one that was never opened, so an active share always shows.
  const thread = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const current = useGuestShareView(environmentId, thread?.guestShare);
  const messagesWait = (thread?.pendingGuestMessageCount ?? 0) > 0;
  const canCreate = useAtomValue(serverEnvironment.createGuestShare.permissionAtom(environmentId));
  const [created, setState] = useState<CreateState>({ status: "idle" });
  const link = created.status === "created" ? createdGuestLinkState(created, current) : null;
  if (created.status === "created" && link === "open" && !created.seen) {
    setState({ ...created, seen: true });
  }
  const state: CreateState =
    link === "ended" ? { status: "failed", message: CREATED_GUEST_LINK_ENDED } : created;
  const [copiedAt, setCopiedAt] = useState<number | null>(null);
  const copyEnded = useDeadlinePassed(copiedAt === null ? null : copiedAt + COPY_FEEDBACK_MS);
  const copied = copiedAt !== null && !copyEnded;
  const creating = state.status === "creating";

  const create = async () => {
    setState({ status: "creating" });
    setCopiedAt(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.createGuestShare,
      { environmentId, input: { threadId } },
      { reportFailure: false },
    );
    if (result._tag === "Success") {
      const { url, share } = result.value;
      setState({ status: "created", url, shareId: share.id, seen: false });
      return;
    }
    if (isAtomCommandInterrupted(result)) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "failed", ...guestShareCreateFailure(squashAtomCommandFailure(result)) });
  };

  const terms = (
    <View key="terms" layout={{ gap: 4 }}>
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
        {m(msg("It works for 24 hours, in several browsers. Then access ends."))}
      </Text>
      <Text fontSize={14} color={theme.muted} numberOfLines={0}>
        {m(msg("Anyone who has the link can join until you revoke it."))}
      </Text>
    </View>
  );

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage gap={20} paddingTop={16} paddingBottom={24} paddingHorizontal={20}>
        <View key="about" layout={{ flexDirection: "row", gap: 12 }}>
          <View
            layout={{
              width: 40,
              height: 40,
              alignItems: "center",
              justifyContent: "center",
              borderWidth: 1,
            }}
            style={{ background: theme.card, borderColor: theme.border, cornerRadius: 20 }}
          >
            <Icon name="person.badge.plus" size={18} color={theme.foreground} />
          </View>
          <Text fontSize={14} color={theme.secondary} numberOfLines={0} layout={{ flex: 1 }}>
            {m(
              msg(
                "The guest watches this thread live, including command output and the agent's reasoning. Each message they send waits until you send or dismiss it.",
              ),
            )}
          </Text>
        </View>
        {state.status === "created" ? (
          <>
            <View key="link" layout={{ gap: 8 }}>
              <View
                layout={{ padding: 14, borderWidth: 1 }}
                style={{
                  background: theme.inputBackground,
                  borderColor: theme.inputBorder,
                  cornerRadius: 16,
                }}
              >
                <Text fontSize={14} color={theme.foreground} numberOfLines={3}>
                  {state.url}
                </Text>
              </View>
              <Text fontSize={14} color={theme.foreground} layout={{ paddingLeft: 4 }}>
                {m(msg("Copy it now: this link is shown only once."))}
              </Text>
            </View>
            <View key="actions" layout={{ flexDirection: "row", gap: 12 }}>
              <View layout={{ flex: 1 }}>
                <Button
                  label={copied ? m(msg("Copied")) : m(msg("Copy"))}
                  icon={copied ? "checkmark" : "doc.on.doc"}
                  fullWidth
                  onPress={() => {
                    copyText(state.url);
                    setCopiedAt(Date.now());
                  }}
                />
              </View>
              <View layout={{ flex: 1 }}>
                <Button
                  label={m(msg("Share"))}
                  icon="square.and.arrow.up"
                  tone="primary"
                  fullWidth
                  onPress={() => shareUrl(state.url)}
                />
              </View>
            </View>
            {terms}
          </>
        ) : (
          <>
            {terms}
            {messagesWait || (current !== null && current.status !== "ended") ? (
              <Text key="warning" fontSize={14} color={theme.request} numberOfLines={0}>
                {messagesWait
                  ? m(
                      msg(
                        "Send or dismiss the guest messages that wait in the thread before you create a new link.",
                      ),
                    )
                  : current?.guestName == null
                    ? m(msg("A new link ends the current one, for everyone who joined with it."))
                    : m(
                        msg`A new link ends the current one, and ${{ guestName: current.guestName }} loses access in every browser.`,
                      )}
              </Text>
            ) : null}
            {state.status === "failed" ? (
              <Text key="failure" fontSize={14} color={theme.danger} numberOfLines={0}>
                {m(state.message)}
              </Text>
            ) : null}
            <Button
              key="create"
              label={creating ? m(msg("Creating...")) : m(msg("Create link"))}
              tone="primary"
              fullWidth
              disabled={creating || !canCreate || messagesWait}
              onPress={() => void create()}
            />
          </>
        )}
      </ScrollPage>
    </View>
  );
}
