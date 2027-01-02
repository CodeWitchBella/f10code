import { useAtomValue } from "@effect/atom-react";
import { type StaticScreenProps } from "@react-navigation/native";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthClientSession,
  type AuthPairingLink,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RTC_DEVICE_LABEL_MAX_LENGTH, withoutHiddenCharacters } from "@t3tools/contracts/rtc";
import { RtcAuthRequestError } from "@t3tools/contracts/rtcAuth";
import { splitRtcPairingLink, type SplitRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import * as Clipboard from "expo-clipboard";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useRef, useState } from "react";
import { Share, View } from "react-native";
import { T, useGT, Var } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { QrCodeImage } from "../../components/QrCodeImage";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { authEnvironment } from "../../state/auth";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { EnvironmentGuestsSection } from "./EnvironmentGuestsSection";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";

type Gt = ReturnType<typeof useGT>;

/** Who may reach the environment, managed with its gateway over the encrypted connection. */
export function SettingsEnvironmentDevicesRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  return <Devices key={route.params.environmentId} environmentId={route.params.environmentId} />;
}

const isRtcAuthRequestError = Schema.is(RtcAuthRequestError);

const clampLabel = (value: string) =>
  withoutHiddenCharacters(value).trim().slice(0, RTC_DEVICE_LABEL_MAX_LENGTH).trim();

const formatTime = (value: DateTime.Utc) =>
  new Date(DateTime.toEpochMillis(value)).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

function failureText(error: unknown, gt: Gt): string {
  if (isRtcAuthRequestError(error)) {
    switch (error.code) {
      case "forbidden":
      case "scope_not_held":
        return gt`This device is not allowed to do that.`;
      case "invalid":
        return gt`The environment refused the request as invalid.`;
      case "busy":
        return gt`Too many pairing links are open. Revoke one, or wait for one to expire.`;
      case "state_unsaved":
        return error.op === "pairing.create"
          ? gt`The environment could not save the pairing link, so it was not created. Its disk may be full: free up space there, then try again.`
          : gt`This is in effect now, but the environment could not save it, so a restart there may undo it. Its disk may be full: free up space there. It keeps trying.`;
      default:
        return gt`The environment could not do that right now. Try again.`;
    }
  }
  return gt`Could not reach the environment. Check the connection and try again.`;
}

function deviceName(session: AuthClientSession, gt: Gt): string {
  if (session.client.label) return session.client.label;
  switch (session.client.deviceType) {
    case "desktop":
      return gt`Desktop`;
    case "mobile":
      return gt`Phone`;
    case "tablet":
      return gt`Tablet`;
    default:
      return gt`Unnamed device`;
  }
}

function Devices({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const connections = useRemoteConnections();
  const environment = connections.connectedEnvironments.find(
    (entry) => entry.environmentId === environmentId,
  );
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const isRtc = presentation?.entry.target._tag === "RtcConnectionTarget";
  const connected = environment?.isEnabled === true && environment.connectionState === "connected";
  const canRead = useEnvironmentScope(environmentId, AuthAccessReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthAccessWriteScope);
  const access = useEnvironmentQuery(
    isRtc && connected && canRead
      ? authEnvironment.accessChanges({ environmentId, input: null })
      : null,
  );
  const createLink = useAtomCommand(authEnvironment.rtcCreatePairingLink, { reportFailure: false });
  const revokeLink = useAtomCommand(authEnvironment.revokePairingLink, { reportFailure: false });
  const revokeDevice = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const revokeOthers = useAtomCommand(authEnvironment.revokeOtherClients, {
    reportFailure: false,
  });
  const renameDevice = useAtomCommand(authEnvironment.renameDevice, { reportFailure: false });
  const [pending, setPending] = useState<string | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{
    readonly id: string;
    /** The device list when the link was made; a later one without the link means it no longer works. */
    readonly before: typeof access.data | undefined;
    /** With its code, so only for the QR code: what is copied, shared or shown comes from `text`. */
    readonly url: string;
    readonly text: SplitRtcPairingLink | null;
    readonly expiresAt: DateTime.Utc;
  } | null>(null);
  const [copied, setCopied] = useState<"link" | "code" | null>(null);

  async function run(
    key: string,
    action: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
    /** Says a failure in a dialog, for a row that can be far from the line at the top. */
    failureTitle?: string,
  ) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(key);
    setError(null);
    // A rejected action (not a failed result) reads as unreachable.
    const result = await action().catch(() => null);
    pendingRef.current = false;
    setPending(null);
    if (result !== null && !AsyncResult.isFailure(result)) return;
    const failure = result === null ? null : squashAtomCommandFailure(result);
    if (failureTitle === undefined) {
      setError(failureText(failure, gt));
      return;
    }
    const unsaved = isRtcAuthRequestError(failure) && failure.code === "state_unsaved";
    Dialog.alert(unsaved ? gt`In effect, but not saved` : failureTitle, failureText(failure, gt));
  }

  function requestPairingLink() {
    Dialog.prompt({
      title: gt`Pair a device`,
      message: gt`Name the new device so you can tell it apart later. You can leave it empty.`,
      placeholder: gt`For example, Work laptop`,
      initialValue: "",
      cancelText: gt`Cancel`,
      confirmText: gt`Create link`,
      onConfirm: (value) => {
        const label = clampLabel(value);
        void run("pair", async () => {
          const result = await createLink({
            environmentId,
            input: label.length > 0 ? { label } : {},
          });
          if (AsyncResult.isSuccess(result)) {
            setCopied(null);
            const { pairingLinkId, url, expiresAt } = result.value;
            const text = Option.getOrNull(splitRtcPairingLink(url));
            setCreated({ id: pairingLinkId, before: undefined, url, text, expiresAt });
            // The list can be older than the link, so only one asked for now says it is gone.
            access.refresh();
          }
          return result;
        });
      },
    });
  }

  function requestRevokeLink(link: AuthPairingLink) {
    Dialog.confirm({
      title: gt`Revoke this pairing link?`,
      message: gt`A device that has not used it yet can no longer pair with it.`,
      cancelText: gt`Cancel`,
      confirmText: gt({ context: "verb, take back access" })`Revoke`,
      destructive: true,
      onConfirm: () =>
        void run(`link:${link.id}`, () => revokeLink({ environmentId, input: { id: link.id } })),
    });
  }

  function requestRename(session: AuthClientSession) {
    Dialog.prompt({
      title: gt`Rename device`,
      initialValue: session.client.label ?? "",
      cancelText: gt`Cancel`,
      confirmText: gt({ context: "verb, change a device's name" })`Rename`,
      onConfirm: (value) => {
        const label = clampLabel(value);
        if (label.length === 0 || label === session.client.label) return;
        void run(`device:${session.sessionId}`, () =>
          renameDevice({ environmentId, input: { sessionId: session.sessionId, label } }),
        );
      },
    });
  }

  function requestRevoke(session: AuthClientSession) {
    Dialog.confirm({
      title: session.current
        ? gt`Forget this device?`
        : gt`Revoke ${{ device: deviceName(session, gt) }}?`,
      message: session.current
        ? gt`This device loses access to the environment. To use it again, pair it with a new link.`
        : gt`The device loses access at once. To use it again, pair it with a new link.`,
      cancelText: gt`Cancel`,
      confirmText: session.current ? gt`Forget` : gt({ context: "verb, take back access" })`Revoke`,
      destructive: true,
      onConfirm: () =>
        void run(`device:${session.sessionId}`, () =>
          revokeDevice({ environmentId, input: { sessionId: session.sessionId } }),
        ),
    });
  }

  function openDevice(session: AuthClientSession) {
    const mayChange = canWrite || session.current;
    if (!mayChange || pending !== null) return;
    Dialog.alert(deviceName(session, gt), undefined, [
      {
        text: gt({ context: "verb, change a device's name" })`Rename`,
        onPress: () => requestRename(session),
      },
      {
        text: session.current
          ? gt`Forget this device`
          : gt({ context: "verb, take back access" })`Revoke`,
        style: "destructive",
        onPress: () => requestRevoke(session),
      },
      { text: gt`Cancel`, style: "cancel" },
    ]);
  }

  function requestRevokeOthers() {
    Dialog.confirm({
      title: gt`Revoke all other devices?`,
      message: gt`Every device except this one loses access, including desktop app windows on the environment's own machine. Each needs a new pairing link to come back. Guests are removed and their links stop working.`,
      cancelText: gt`Cancel`,
      confirmText: gt`Revoke others`,
      destructive: true,
      onConfirm: () => void run("others", () => revokeOthers({ environmentId, input: {} })),
    });
  }

  const snapshot = access.data?.type === "snapshot" ? access.data.payload : null;
  const sessions = snapshot?.clientSessions ?? [];
  const links = snapshot?.pairingLinks ?? [];
  const guests = snapshot?.guests ?? [];
  const busy = pending !== null;
  if (created !== null) {
    if (created.before === undefined) setCreated({ ...created, before: access.data });
    else if (
      snapshot !== null &&
      access.data !== created.before &&
      !links.some((link) => link.id === created.id)
    )
      setCreated(null);
  }

  return (
    <SettingsScreen title={gt`Devices`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!isRtc ? (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>Devices are managed here only for environments paired with an encrypted link.</T>
          </Text>
        ) : !connected ? (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>Connect this environment to manage its devices.</T>
          </Text>
        ) : !canRead ? (
          <Text className="px-2 text-sm text-foreground-muted">
            <T>This device is not allowed to see which devices have access.</T>
          </Text>
        ) : (
          <>
            {error ? (
              <Text selectable className="px-2 text-sm text-danger-foreground">
                {error}
              </Text>
            ) : access.error ? (
              <Text selectable className="px-2 text-sm text-danger-foreground">
                {access.error}
              </Text>
            ) : null}
            <SettingsSection title={gt`Pair a device`}>
              <SettingsActionRow
                icon="plus"
                label={gt`Create pairing link`}
                description={
                  canWrite
                    ? gt`Each link works once, for one new device.`
                    : gt`This device is not allowed to pair others.`
                }
                disabled={!canWrite || busy}
                loading={pending === "pair"}
                onPress={requestPairingLink}
              />
              {created ? (
                <>
                  <View className="items-center gap-2 px-4 pt-4">
                    <QrCodeImage
                      value={created.url}
                      size={240}
                      accessibilityLabel={gt`Pairing link. Scan to open on another device`}
                    />
                    <Text className="text-center text-xs text-foreground-muted">
                      <T>The QR code includes the pairing code, so don't share a picture of it.</T>
                    </Text>
                  </View>
                  {created.text === null ? null : (
                    <View className="gap-2 p-4">
                      <Text className="text-xs text-foreground-muted">
                        <T>Or open this link there and type the code:</T>
                      </Text>
                      <Text selectable className="text-sm text-foreground" numberOfLines={3}>
                        {created.text.link}
                      </Text>
                      <Text
                        selectable
                        numberOfLines={1}
                        adjustsFontSizeToFit
                        className="text-center font-mono text-2xl tracking-widest text-foreground"
                      >
                        {created.text.code}
                      </Text>
                      <Text className="text-xs text-foreground-muted">
                        <T>
                          Don't send the two together: whoever has both can pair. The link expires{" "}
                          <Var>{formatTime(created.expiresAt)}</Var>.
                        </T>
                      </Text>
                    </View>
                  )}
                  {created.text === null ? null : (
                    <PairingLinkActions text={created.text} copied={copied} onCopied={setCopied} />
                  )}
                </>
              ) : null}
            </SettingsSection>
            {links.length > 0 ? (
              <SettingsSection title={gt`Open pairing links`}>
                {links.map((link) => (
                  <SettingsActionRow
                    key={link.id}
                    icon="link"
                    label={link.label ?? gt`Unnamed link`}
                    description={gt`Expires ${{ time: formatTime(link.expiresAt) }}. Tap to revoke.`}
                    disabled={!canWrite || busy}
                    loading={pending === `link:${link.id}`}
                    onPress={() => requestRevokeLink(link)}
                  />
                ))}
              </SettingsSection>
            ) : null}
            <SettingsSection title={gt`Devices with access`}>
              {access.isPending && snapshot === null ? (
                <Text className="p-4 text-sm text-foreground-muted">
                  <T>Loading…</T>
                </Text>
              ) : null}
              {sessions.map((session) => (
                <SettingsActionRow
                  key={session.sessionId}
                  icon={session.client.deviceType === "desktop" ? "desktopcomputer" : "iphone"}
                  label={deviceName(session, gt)}
                  description={[
                    session.current ? gt`This device` : null,
                    session.connected ? gt`Connected` : gt`Not connected`,
                  ]
                    .filter((part) => part !== null)
                    .join(" · ")}
                  disabled={!(canWrite || session.current) || busy}
                  loading={pending === `device:${session.sessionId}`}
                  onPress={() => openDevice(session)}
                />
              ))}
              {canWrite && (guests.length > 0 || sessions.some((session) => !session.current)) ? (
                <SettingsActionRow
                  icon="xmark.circle"
                  tone="danger"
                  label={gt`Revoke all other devices`}
                  disabled={busy}
                  loading={pending === "others"}
                  onPress={requestRevokeOthers}
                />
              ) : null}
            </SettingsSection>
            {snapshot === null ? null : (
              <EnvironmentGuestsSection
                environmentId={environmentId}
                guests={guests}
                canWrite={canWrite}
                pending={pending}
                run={run}
              />
            )}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function PairingLinkActions({
  text,
  copied,
  onCopied,
}: {
  readonly text: SplitRtcPairingLink;
  readonly copied: "link" | "code" | null;
  readonly onCopied: (copied: "link" | "code") => void;
}) {
  const gt = useGT();
  return (
    <>
      <SettingsActionRow
        icon="doc.on.doc"
        label={copied === "link" ? gt`Copied` : gt`Copy link`}
        onPress={() => void Clipboard.setStringAsync(text.link).then(() => onCopied("link"))}
      />
      <SettingsActionRow
        icon="doc.on.doc"
        label={copied === "code" ? gt`Copied` : gt({ context: "pairing code" })`Copy code`}
        onPress={() => void Clipboard.setStringAsync(text.code).then(() => onCopied("code"))}
      />
      <SettingsActionRow
        icon="square.and.arrow.up"
        label={gt`Share link`}
        onPress={() => void Share.share({ message: text.link }).catch(() => undefined)}
      />
    </>
  );
}
