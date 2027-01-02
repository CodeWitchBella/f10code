import {
  connectionRouteId,
  connectionRoutes,
  type ConnectionCatalogEntry,
  DIRECT_CONNECTIONS,
  isRetiredRoute,
  GUEST_LINK_REFUSAL,
  PAIRING_CODE_HINT,
  PAIRING_CODE_PLACEHOLDER,
  pairingCodeProblem,
} from "@t3tools/client-runtime/connection";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { CLI_COMMAND } from "@t3tools/shared/distribution";
import { isRtcPairingLink } from "@t3tools/shared/remote";
import { parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";
import { useMessages, T, useGT } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import * as Device from "expo-device";
import * as Haptics from "expo-haptics";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef, useState } from "react";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import Svg, { Defs, RadialGradient, Rect, Stop } from "react-native-svg";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { cn } from "../../lib/cn";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { AppText as Text, AppTextInput, type AppTextInputProps } from "../../components/ui/AppText";
import { FrostedCutout } from "../../components/ui/FrostedCutout";
import { environmentCatalog } from "../../connection/catalog";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  buildPairingUrl,
  ENCRYPTED_PAIRING_LINK_SCAN_ONLY,
  extractPairingUrlFromQrPayload,
  INVALID_ENCRYPTED_PAIRING_LINK,
  NEEDS_ENCRYPTED_PAIRING_LINK,
  parsePairingUrl,
} from "./pairing";
import {
  pairEnvironmentEncrypted,
  type PairingOutcome,
  useRemoteConnections,
} from "../../state/use-remote-environment-registry";
import { SymbolView } from "../../components/ui/AppSymbol";
import {
  autoConnectReport,
  devAutoConnectAttemptAtom,
  pairingLinksAllowed,
} from "./devAutoConnect";
import { linkedEnvironmentPrefillAtom } from "./linkedEnvironmentPrefill";
import { openedPairingLinkAtom } from "./openedPairingLink";
import type { PairAgainCause } from "./ConnectionDiagnosisDetails";
import { leaveSettingsPage } from "../settings/settings-navigation";
import { workspaceHasColumns } from "../layout/workspace/workspace-selection-store";

type ConnectionsNewRouteParams = {
  readonly mode?: string;
  readonly pairingUrl?: string;
  readonly autoConnect?: string;
  readonly routeFor?: EnvironmentId;
  /** Why `routeFor` needs a new encrypted pairing; pairs again without asking to replace the old one. */
  readonly pairAgain?: string;
  /** A linked machine this app chose to pair with; its details come from app state, never the link. */
  readonly linked?: string;
  /** The `openedPairingLinkAtom` link that opened this form. */
  readonly opened?: string;
  /** When a link refused here last landed on the open form. */
  readonly refusedAt?: number | string;
};

const readPairAgainCause = (value: string | undefined): PairAgainCause | null =>
  value === "revoked" || value === "keys-missing" || value === "direct" ? value : null;

/** Matches the dialer's limit on the name an environment lists this device under. */
const DEVICE_NAME_MAX_LENGTH = 80;

/** The name of a saved environment whose encrypted pairing a new link would replace, else null. */
function encryptedPairingLabel(saved: ConnectionCatalogEntry | undefined): string | null {
  if (saved === undefined) return null;
  return connectionRoutes(saved).some((route) => route.target._tag === "RtcConnectionTarget")
    ? saved.target.label
    : null;
}

export function ConnectionsNewRouteScreen({
  route,
}: StaticScreenProps<ConnectionsNewRouteParams | undefined>) {
  const params = route.params ?? {};
  const linkedPairingUrl = params.pairingUrl?.trim() ?? "";
  // Never from this param, in any build: another app can claim the scheme and read the link's code.
  const refusedLink = isRtcPairingLink(linkedPairingUrl) ? linkedPairingUrl : null;
  // Store builds ignore the prefill so a link can never supply an attacker-chosen host and token.
  const allowedPairingUrl = pairingLinksAllowed() ? linkedPairingUrl : "";
  // A new prefill link replaces whatever the form held; a refused one leaves it, prefill included.
  const [routePairingUrl, setRoutePairingUrl] = useState(
    refusedLink === null ? allowedPairingUrl : "",
  );
  if (refusedLink === null && allowedPairingUrl !== routePairingUrl) {
    setRoutePairingUrl(allowedPairingUrl);
  }
  const known = useAtomValue(linkedEnvironmentPrefillAtom);
  const linked = known !== null && known.environmentId === params.linked ? known : null;
  const routeFor = params.routeFor ?? linked?.environmentId;
  const opened = useAtomValue(openedPairingLinkAtom);
  return (
    <PairingForm
      key={`${routePairingUrl}:${linked?.environmentId ?? ""}`}
      routePairingUrl={routePairingUrl}
      refusedLink={refusedLink === null ? null : `${params.refusedAt ?? ""}:${refusedLink}`}
      openedLink={opened !== null && opened.id === params.opened ? opened : null}
      routeFor={routeFor}
      pairAgain={routeFor === undefined ? null : readPairAgainCause(params.pairAgain)}
      linked={linked}
    />
  );
}

type PairingFormProps = {
  readonly routePairingUrl: string;
  /** Each arrival of an encrypted pairing link through a deep link, which the form never uses. */
  readonly refusedLink: string | null;
  readonly openedLink: { readonly id: string; readonly link: string } | null;
  readonly routeFor: EnvironmentId | undefined;
  readonly pairAgain: PairAgainCause | null;
  readonly linked: { readonly label: string; readonly host: string | null } | null;
};

function PairingForm({
  routePairingUrl,
  refusedLink,
  openedLink,
  routeFor,
  pairAgain,
  linked,
}: PairingFormProps) {
  const m = useMessages();
  const gt = useGT();
  const { connectionPairingUrl, onChangeConnectionPairingUrl, onConnectPress } =
    useRemoteConnections();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, "route removal");
  const linkOnly = pairAgain !== null || !DIRECT_CONNECTIONS;
  // The saved name, else the short id: a revoked environment may never have reported its name.
  const routeForLabel =
    routeFor === undefined
      ? ""
      : (catalog.entries.get(routeFor)?.target.label ?? shortEnvironmentId(routeFor) ?? routeFor);
  const [initialPairing] = useState(() => parsePairingUrl(routePairingUrl || connectionPairingUrl));
  const [hostInput, setHostInput] = useState(linkOnly ? "" : (linked?.host ?? initialPairing.host));
  const [codeInput, setCodeInput] = useState(linkOnly ? "" : initialPairing.code);
  /** The whole end-to-end encrypted link, never split: its keys and mailbox live in it. */
  const [encryptedLink, setEncryptedLink] = useState<{
    readonly link: string;
    readonly from: "scan" | "paste" | "opened";
  } | null>(null);
  const encrypted = encryptedLink === null ? null : parseRtcPairingLink(encryptedLink.link);
  const pairable =
    encrypted?._tag === "Valid" || encrypted?._tag === "NeedsCode" ? encrypted : null;
  const [deviceName, setDeviceName] = useState(() => Device.modelName?.trim() ?? "");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(() =>
    initialPairing.encrypted
      ? m(ENCRYPTED_PAIRING_LINK_SCAN_ONLY)
      : linkOnly && initialPairing.host
        ? m(NEEDS_ENCRYPTED_PAIRING_LINK)
        : null,
  );
  const [dismissedRefusal, setDismissedRefusal] = useState<string | null>(null);
  // The user's own edit or submit dismisses the dev auto-connect report.
  const [ownAttempt, setOwnAttempt] = useState(false);
  const autoConnect = autoConnectReport(
    useAtomValue(devAutoConnectAttemptAtom),
    routePairingUrl,
    ownAttempt,
  );
  const connecting = isSubmitting || autoConnect.connecting;
  const [confirming, setConfirming] = useState(false);
  const [seenLinkId, setSeenLinkId] = useState<string | null>(null);
  const [openedLinkUnused, setOpenedLinkUnused] = useState(false);
  // Any page or app can open one, so it never takes the place of a link the user scanned or pasted,
  // of the one that is pairing (a retry would pair with another machine), or of the one a dialog
  // asks about: the user would answer for the wrong link.
  if (openedLink !== null && openedLink.id !== seenLinkId) {
    setSeenLinkId(openedLink.id);
    if (connecting || confirming || (encryptedLink !== null && encryptedLink.from !== "opened")) {
      setOpenedLinkUnused(true);
    } else {
      setEncryptedLink({ link: openedLink.link, from: "opened" });
      setHostInput("");
      setCodeInput("");
      setSubmitError(null);
      setOpenedLinkUnused(false);
      setDismissedRefusal(refusedLink);
      setOwnAttempt(true);
    }
  }
  const pairingConnectionError =
    submitError ??
    (refusedLink !== null && refusedLink !== dismissedRefusal
      ? m(ENCRYPTED_PAIRING_LINK_SCAN_ONLY)
      : null) ??
    autoConnect.error ??
    (encrypted === null || pairable !== null
      ? null
      : m(encrypted._tag === "Guest" ? GUEST_LINK_REFUSAL : INVALID_ENCRYPTED_PAIRING_LINK));
  const openedLinkNotice = openedLinkUnused
    ? gt`Another pairing link was opened but not used. To use it, clear this one, then open it again.`
    : null;
  // The notice comes before an error, not after it: the user just opened that link.
  const problem =
    [openedLinkNotice, pairingConnectionError].filter((text) => text !== null).join("\n\n") || null;
  // Pair again opens the scanner on arrival, asking for the camera if it may.
  const [cameraPermission, requestCameraPermission] = useCameraPermissions({
    request: pairAgain !== null,
  });
  const screenFocused = useIsFocused();
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a pairing that settles after this form is gone does not update or navigate
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [scannerLocked, setScannerLocked] = useState(false);
  // Park the camera after a good scan.
  const [scannerPaused, setScannerPaused] = useState(false);
  const cameraActive = cameraPermission?.granted === true && screenFocused && !scannerPaused;
  // Whether something else was copied after the held link was pasted.
  const clipboardChangedRef = useRef(false);
  const holdsPastedLink = encryptedLink?.from === "paste";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- watches the system clipboard while it may still hold the pasted link
  useEffect(() => {
    if (!holdsPastedLink) return;
    // iOS reports only changes made while this app is in the foreground.
    const subscription = Clipboard.addClipboardListener(() => {
      clipboardChangedRef.current = true;
    });
    return () => subscription.remove();
  }, [holdsPastedLink]);

  const headerIconColor = useUniwindTheme()["--color-icon"];

  const connectDisabled =
    connecting ||
    (encrypted === null
      ? hostInput.trim().length === 0
      : pairable === null || (pairable._tag === "NeedsCode" && codeInput.trim().length === 0));

  const clearError = () => {
    setSubmitError(null);
    setOpenedLinkUnused(false);
    setDismissedRefusal(refusedLink);
    setOwnAttempt(true);
  };
  const refuseDirectPairing = () => {
    setSubmitError(
      pairAgain === null
        ? m(NEEDS_ENCRYPTED_PAIRING_LINK)
        : gt`Pair again needs an end-to-end encrypted pairing link.`,
    );
    setOwnAttempt(true);
  };

  const holdEncryptedLink = (link: string, from: "scan" | "paste") => {
    setEncryptedLink({ link: link.trim(), from });
    clipboardChangedRef.current = false;
    setHostInput("");
    setCodeInput("");
    clearError();
  };

  const clearEncryptedLink = () => {
    setEncryptedLink(null);
    setCodeInput("");
    clearError();
  };

  const handleHostChange = (value: string) => {
    if (isRtcPairingLink(value)) {
      holdEncryptedLink(value, "paste");
      return;
    }
    const pairing = linkOnly ? null : parsePairingUrl(value);
    if (pairing?.code) {
      setHostInput(pairing.host);
      setCodeInput(pairing.code);
    } else {
      setHostInput(value);
    }
    clearError();
  };

  const handleCodeChange = (value: string) => {
    setCodeInput(value);
    clearError();
  };

  const handleScanPress = async () => {
    const permission = await requestCameraPermission();
    if (permission.granted) {
      setScannerPaused(false);
      return;
    }
    if (permission.canAskAgain) return;
    Dialog.alert(
      gt`Camera access needed`,
      gt`Camera access was denied for this app. Open Settings to enable it.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Open Settings`, onPress: () => void Linking.openSettings() },
      ],
    );
  };

  const handleQrScan = ({ data }: { readonly data: string }) => {
    if (scannerLocked) {
      return;
    }

    setScannerLocked(true);

    try {
      const pairingUrl = extractPairingUrlFromQrPayload(data);
      setScannerPaused(true);
      setScannerLocked(false);
      if (isRtcPairingLink(pairingUrl)) {
        holdEncryptedLink(pairingUrl, "scan");
        return;
      }
      if (linkOnly) {
        refuseDirectPairing();
        return;
      }
      const { host, code } = parsePairingUrl(pairingUrl);
      setHostInput(host);
      setCodeInput(code);
      onChangeConnectionPairingUrl(pairingUrl);
    } catch (error) {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      Dialog.alert(
        gt`Invalid QR code`,
        error instanceof Error
          ? (errorDisplayMessage(error, m) ?? error.message)
          : gt`Scanned QR code was not recognized.`,
      );
      setTimeout(() => {
        setScannerLocked(false);
      }, 600);
    }
  };

  const finish = (outcome: PairingOutcome) => {
    if (!mountedRef.current) return;
    setIsSubmitting(false);
    setSubmitError(outcome.error);
    if (!navigation.isFocused()) return;
    void Haptics.notificationAsync(
      outcome.ok
        ? Haptics.NotificationFeedbackType.Success
        : Haptics.NotificationFeedbackType.Error,
    );
    if (outcome.ok) {
      // Replacing with Home would nest it inside any sheet below; return to the opener.
      if (!navigation.canGoBack()) {
        navigation.dispatch(StackActions.replace("Home"));
      } else {
        // Added from the Settings list, the new environment shows on Environments.
        leaveSettingsPage(navigation, workspaceHasColumns(), "SettingsEnvironments");
      }
    }
  };

  const start = () => {
    setSubmitError(null);
    setDismissedRefusal(refusedLink);
    setOwnAttempt(true);
    setIsSubmitting(true);
  };

  const pairEncrypted = async (
    link: { readonly pairingLink: string; readonly pairingCode?: string },
    codeInClipboard: boolean,
    replaceRtcPairing: boolean,
  ) => {
    start();
    const label = deviceName.trim();
    const outcome = await pairEnvironmentEncrypted({
      ...link,
      ...(label ? { label } : {}),
      ...(routeFor === undefined ? {} : { expectedEnvironmentId: routeFor }),
      ...(replaceRtcPairing ? { replaceRtcPairing } : {}),
    });
    const replaced = routeFor === undefined ? undefined : catalog.entries.get(routeFor);
    if (outcome.ok && replaced !== undefined) {
      // The new route replaces the ones that can't connect anymore.
      for (const route of connectionRoutes(replaced)) {
        if (!isRetiredRoute(route)) continue;
        await removeRoute({
          environmentId: replaced.target.environmentId,
          routeId: connectionRouteId(route.target),
        });
      }
    }
    // The clipboard held this link moments ago, and its one-time code may now be spent: don't
    // leave it for other apps, unless something else was copied since. Never read it back,
    // which iOS asks the user to allow.
    if (codeInClipboard && !clipboardChangedRef.current) {
      clipboardChangedRef.current = true;
      void Clipboard.setStringAsync("").catch(() => false);
    }
    finish(outcome);
  };

  const handleSubmit = async () => {
    // A second dialog would cancel the first, and with it the hold on links opened meanwhile.
    if (confirming) return;
    if (encryptedLink !== null) {
      if (pairable === null) return;
      const needsCode = pairable._tag === "NeedsCode";
      const codeProblem = needsCode ? pairingCodeProblem(codeInput) : null;
      if (codeProblem !== null) {
        clearError();
        setSubmitError(m(codeProblem));
        return;
      }
      const link = {
        pairingLink: encryptedLink.link,
        ...(needsCode ? { pairingCode: codeInput } : {}),
      };
      const saved = catalog.entries.get(pairable.fragment.env);
      const replacing = encryptedPairingLabel(saved);
      const codeInClipboard = encryptedLink.from === "paste" && !needsCode;
      const opened = encryptedLink.from === "opened";
      // Pair again is the confirmation: the user asked to replace the pairing it removed. But
      // anyone can open a link here that claims to be for a saved environment, so those always ask.
      if (opened || (replacing !== null && pairAgain === null)) {
        const environment = saved?.target.label ?? shortEnvironmentId(pairable.fragment.env);
        const replacesDirect =
          saved !== undefined &&
          pairable.fragment.env === routeFor &&
          connectionRoutes(saved).some((route) => isRetiredRoute(route));
        const message = [
          gt`This pairing link was opened from outside the app. Continue only if it's from your own computer or from someone you trust: the app can't check who made it.`,
          saved && gt`The link claims to be for ${{ environment: saved.target.label }}.`,
          replacesDirect && gt`Pairing removes the saved direct connection.`,
        ];
        setConfirming(true);
        Dialog.confirm({
          title:
            replacing !== null
              ? gt`Replace the encrypted pairing for ${{ environment: replacing }}?`
              : environment === null
                ? gt`Pair with a new computer?`
                : gt`Pair with ${{ environment }}?`,
          ...(opened ? { message: message.filter(Boolean).join("\n\n") } : {}),
          confirmText:
            replacing === null
              ? gt({ context: "confirm button, connects this device to a computer" })`Pair`
              : gt({ context: "confirm button, replaces a pairing" })`Replace`,
          destructive: replacing !== null,
          onCancel: () => setConfirming(false),
          onConfirm: () => {
            setConfirming(false);
            void pairEncrypted(link, codeInClipboard, replacing !== null);
          },
        });
        return;
      }
      await pairEncrypted(link, codeInClipboard, replacing !== null);
      return;
    }
    if (linkOnly) {
      refuseDirectPairing();
      return;
    }
    const pairingUrl = buildPairingUrl(hostInput, codeInput);
    start();
    onChangeConnectionPairingUrl(pairingUrl);
    finish(await onConnectPress(pairingUrl, routeFor));
  };

  const hint =
    pairAgain === "revoked"
      ? gt`${{ environment: routeForLabel }} removed this device. Create a new encrypted pairing link in its Settings → Sharing & access, then scan or paste it here. It replaces this device's old pairing.`
      : pairAgain === "keys-missing"
        ? gt`This device needs a new encrypted pairing with ${{ environment: routeForLabel }}. Create a new encrypted pairing link in its Settings → Sharing & access, then scan or paste it here.`
        : pairAgain === "direct"
          ? gt`F10 now only connects end-to-end encrypted. On ${{ environment: routeForLabel }}, create an encrypted pairing link in Settings → Sharing & access, then scan or paste it here. It replaces the saved direct connection.`
          : linked
            ? linkOnly
              ? gt`Create an encrypted pairing link on ${{ environment: linked.label }}, in its Settings → Sharing & access, then scan or paste it here.`
              : gt`Create a pairing code on ${{ environment: linked.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
            : linkOnly
              ? gt`On the other machine, open Settings → Sharing & access and create an end-to-end encrypted pairing link. The machine keeps its own provider credentials.`
              : gt`For machines on your local network or tailnet. The machine keeps its own provider credentials.`;

  return (
    <SettingsScreen
      title={
        pairAgain !== null
          ? gt`Pair again with ${{ environment: routeForLabel }}`
          : linked
            ? gt`Connect to ${{ environment: linked.label }}`
            : gt`Add environment`
      }
      actions={[
        {
          accessibilityLabel: connecting
            ? gt({ context: "connection status" })`Connecting`
            : pairAgain !== null
              ? gt`Pair again`
              : gt`Add environment`,
          loading: connecting,
          icon: "checkmark",
          tintColor: headerIconColor,
          disabled: connectDisabled,
          onPress: () => {
            void handleSubmit();
          },
        },
      ]}
    >
      <ScrollView
        nestedScrollEnabled
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 4,
          paddingBottom: Math.max(insets.bottom, 18) + 18,
        }}
      >
        <View collapsable={false} className="gap-6.5">
          <PairingScanCard
            cameraActive={cameraActive}
            onScan={handleQrScan}
            onScanPress={() => void handleScanPress()}
          />

          <View collapsable={false} className="gap-2">
            <Text className="px-4 text-sm font-t3-medium text-foreground-muted">
              {encryptedLink !== null
                ? gt`End-to-end encrypted pairing`
                : pairAgain !== null
                  ? gt`Or paste the new pairing link`
                  : linkOnly
                    ? gt`Or paste the pairing link`
                    : gt`Or enter the address and code`}
            </Text>
            <View
              collapsable={false}
              className={cn(
                "overflow-hidden rounded-[26px] border-continuous border bg-grouped-card",
                problem ? "border-danger-foreground" : "border-transparent",
              )}
            >
              {encryptedLink !== null ? (
                <>
                  <EncryptedLinkRow
                    environmentId={pairable?.fragment.env ?? null}
                    onClear={clearEncryptedLink}
                  />
                  {pairable?._tag === "NeedsCode" ? (
                    <>
                      <View className="ml-4 border-t border-border-subtle" />
                      <PairingInputRow
                        label={gt({ context: "pairing code field" })`Code`}
                        placeholder={PAIRING_CODE_PLACEHOLDER}
                        returnKeyType="next"
                        value={codeInput}
                        editable={!connecting}
                        onChangeText={handleCodeChange}
                      />
                    </>
                  ) : null}
                  <View className="ml-4 border-t border-border-subtle" />
                  <PairingInputRow
                    label={gt({ context: "this device's name, shown to the environment" })`Name`}
                    placeholder={gt`This device's name`}
                    maxLength={DEVICE_NAME_MAX_LENGTH}
                    returnKeyType="go"
                    value={deviceName}
                    onChangeText={setDeviceName}
                    onSubmitEditing={() => {
                      if (!connectDisabled) void handleSubmit();
                    }}
                  />
                </>
              ) : (
                <>
                  <PairingInputRow
                    label={linkOnly ? gt({ context: "pairing link field" })`Link` : gt`Address`}
                    keyboardType="url"
                    placeholder={
                      pairAgain !== null
                        ? gt`Paste the new pairing link`
                        : linkOnly
                          ? gt`Paste the pairing link`
                          : "192.168.1.100:3773"
                    }
                    value={hostInput}
                    onChangeText={handleHostChange}
                  />
                  {linkOnly ? null : (
                    <>
                      <View className="ml-4 border-t border-border-subtle" />
                      <PairingInputRow
                        label={gt({ context: "pairing code field" })`Code`}
                        placeholder={gt`Pairing code`}
                        returnKeyType="go"
                        value={codeInput}
                        onChangeText={handleCodeChange}
                        onSubmitEditing={() => {
                          if (!connectDisabled) void handleSubmit();
                        }}
                      />
                    </>
                  )}
                </>
              )}
            </View>
            <Text
              accessibilityLiveRegion="polite"
              className={cn(
                "px-4 text-sm leading-normal",
                problem ? "text-danger-foreground" : "text-foreground-muted",
              )}
            >
              {problem ??
                (pairable?._tag === "NeedsCode" ? `${m(PAIRING_CODE_HINT)}\n\n` : "") +
                  (pairable !== null
                    ? gt`Signaling goes through ${{ host: new URL(pairable.fragment.nt).host }}, which can't read the connection. Not available over it yet: device streams and MCP apps.`
                    : hint)}
            </Text>
          </View>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

/**
 * Stands in for the address and code: the link names no trustworthy environment name until the
 * signed pair answer does, so only its environment id is shown.
 */
function EncryptedLinkRow(props: {
  readonly environmentId: string | null;
  readonly onClear: () => void;
}) {
  const gt = useGT();
  const shortId = props.environmentId === null ? null : shortEnvironmentId(props.environmentId);
  return (
    <View collapsable={false} className="min-h-[56px] flex-row items-center gap-3 pl-4">
      <SymbolView
        name={{ ios: "lock.shield", android: "lock" }}
        size={20}
        tintColorClassName="accent-icon"
        type="monochrome"
      />
      <View className="min-w-0 flex-1 py-2">
        <Text className="text-base leading-[23px] text-foreground">
          {gt`Encrypted pairing link`}
        </Text>
        {shortId === null ? null : (
          <Text numberOfLines={1} className="text-sm text-foreground-muted">
            {gt`Environment ${{ id: shortId }}`}
          </Text>
        )}
      </View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Clear the pairing link`}
        hitSlop={8}
        onPress={props.onClear}
        className="min-h-11 min-w-11 items-center justify-center active:opacity-70"
      >
        <SymbolView
          name="xmark.circle.fill"
          size={18}
          tintColorClassName="accent-icon-subtle"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}

/** Null for anything but the UUID servers generate: a link can put any text there, even a name. */
function shortEnvironmentId(id: string): string | null {
  return /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id) ? `${id.slice(0, 8)}…` : null;
}

const SCAN_CARD_HEIGHT = 250;
const SCAN_RETICLE_SIZE = 150;
const SCAN_RETICLE_TOP = 36;
const SCAN_RETICLE_RADIUS = 28;

function PairingScanCard(props: {
  readonly cameraActive: boolean;
  readonly onScan: (result: { readonly data: string }) => void;
  readonly onScanPress: () => void;
}) {
  const gt = useGT();
  const light = useAppearancePreferences().themeAppearance === "light";
  const hint = gt`On desktop, open Sharing & access or run ${{ command: `${CLI_COMMAND} pair` }}.`;
  return (
    <Pressable
      accessibilityRole={props.cameraActive ? undefined : "button"}
      accessibilityLabel={props.cameraActive ? undefined : gt`Scan QR code`}
      disabled={props.cameraActive}
      onPress={props.onScanPress}
      className={cn(
        "overflow-hidden rounded-[26px] border-continuous",
        light ? "bg-white" : "bg-black",
      )}
      style={{ height: SCAN_CARD_HEIGHT }}
    >
      <Svg accessibilityElementsHidden height="100%" style={StyleSheet.absoluteFill} width="100%">
        <Defs>
          <RadialGradient id="pairing-scan-backdrop" cx="50%" cy="50%" r="50%">
            <Stop offset="0%" stopColor={light ? "#f4f4f5" : "#2e2e2e"} />
            <Stop offset="100%" stopColor={light ? "#d9d9dc" : "#0e0e0e"} />
          </RadialGradient>
        </Defs>
        <Rect fill="url(#pairing-scan-backdrop)" height="100%" width="100%" />
      </Svg>

      {props.cameraActive ? (
        <>
          <CameraView
            active
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={props.onScan}
            style={StyleSheet.absoluteFill}
          />
          <FrostedCutout
            cutoutTop={SCAN_RETICLE_TOP}
            cutoutWidth={SCAN_RETICLE_SIZE}
            cutoutHeight={SCAN_RETICLE_SIZE}
            cutoutRadius={SCAN_RETICLE_RADIUS}
            appearance={light ? "light" : "dark"}
          />
        </>
      ) : null}

      <View
        pointerEvents="none"
        className="absolute inset-x-0 items-center gap-3.5"
        style={{ top: SCAN_RETICLE_TOP }}
      >
        <View
          className={cn(
            "items-center justify-center gap-2 border-continuous border-[3px]",
            light ? "border-black/70" : "border-white/80",
          )}
          style={{
            borderRadius: SCAN_RETICLE_RADIUS,
            height: SCAN_RETICLE_SIZE,
            width: SCAN_RETICLE_SIZE,
          }}
        >
          {props.cameraActive ? null : (
            <>
              <SymbolView
                name="qrcode.viewfinder"
                size={44}
                tintColorClassName={light ? "accent-black/60" : "accent-white/70"}
                type="monochrome"
                weight="light"
              />
              <Text
                className={cn("font-t3-medium text-sm", light ? "text-black/70" : "text-white/80")}
              >
                <T>Tap to scan</T>
              </Text>
            </>
          )}
        </View>
        <Text className={cn("text-center text-sm", light ? "text-black/70" : "text-white/80")}>
          {hint}
        </Text>
      </View>
    </Pressable>
  );
}

function PairingInputRow({
  label,
  ...inputProps
}: Omit<AppTextInputProps, "accessibilityLabel" | "className"> & {
  readonly label: string;
}) {
  return (
    <View collapsable={false} className="min-h-[48px] flex-row items-center gap-3 px-4">
      <Text
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        className="w-20 text-base leading-[23px] text-foreground-muted"
      >
        {label}
      </Text>
      <AppTextInput
        {...inputProps}
        accessibilityLabel={label}
        autoCapitalize="none"
        autoCorrect={false}
        lineBreakModeIOS="middle"
        textAlignVertical="center"
        className="min-h-[48px] flex-1 self-stretch rounded-none border-0 bg-transparent p-0 text-base leading-[23px]"
      />
    </View>
  );
}
