import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { ChevronsLeftRightEllipsisIcon, PlusIcon, TerminalIcon, LockIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { T, useGT, useMessages, Var } from "gt-react";
import type { RtcCodelessPairingLinkFragment } from "@t3tools/contracts/rtc";
import type {
  DesktopDiscoveredSshHost,
  DesktopSshEnvironmentTarget,
  DesktopSshPairResult,
} from "@t3tools/contracts/ipc";
import {
  connectionRouteId,
  connectionRoutes,
  isRetiredRoute,
  PAIRING_CODE_HINT,
  PAIRING_CODE_PLACEHOLDER,
  routeSshTarget,
} from "@t3tools/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isSamePairingLink, parseRtcPairingLink } from "@t3tools/shared/rtc/pairingLink";

import { cn } from "../../lib/utils";
import { formatDesktopSshTarget } from "./EnvironmentRow";
import { SshPairingStep, type SshPairingStepResult } from "./SshPairingStep";
import { environmentCatalog } from "~/connection/catalog";
import { Input } from "../ui/input";
import { CommandShortcut } from "../ui/command";
import {
  Autocomplete,
  AutocompleteEmpty,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
  AutocompletePopup,
} from "../ui/autocomplete";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { AnimatedHeight } from "../AnimatedHeight";
import {
  connectPairing as connectPairingAtom,
  connectRtcPairing as connectRtcPairingAtom,
} from "~/connection/onboarding";
import { defaultDeviceLabel } from "~/connection/clientMetadata";
import { currentClientMetadata } from "~/connection/platform";
import { useEnvironmentQuery } from "~/state/query";
import { desktopSshHostsStateAtom, filterDiscoveredSshHosts } from "~/state/desktopSshHosts";
import type { EnvironmentPresentation } from "~/state/environments";
import { type AddEnvironmentPrefill, openedPairingLinkAtom } from "~/state/linkedThreadView";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useAtomCommand } from "../../state/use-atom-command";
import { DIRECT_PAIRING_REFUSAL } from "../../hostedApp";
import { HostedTrustNotice } from "../auth/HostedTrustNotice";
import { primaryServerKeybindingsAtom } from "~/state/server";
import {
  resolveShortcutCommand,
  shortcutLabelForCommand,
  threadJumpCommandForIndex,
  threadJumpIndexFromCommand,
} from "../../keybindings";
import {
  INVALID_RTC_PAIRING_LINK,
  parseManualDesktopSshTarget,
  parsePairingUrlFields,
  parseRemotePairingFields,
  rtcPairingLinkRefusal,
  formatDesktopSshConnectionError,
} from "./ConnectionsSettings.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { requestConfirmDialog } from "~/confirmDialog";
import {
  findSavedSshTunnel,
  findSavedSshTunnelByAddress,
  savedEncryptedPairingLabel,
  savedSshTarget,
} from "~/rtc/rtcRepair";
import { desktopRenderFramesSupported } from "~/rtc/desktopRenderFrames";

const SSH_PROTOCOL_NAME = "SSH";
const EMPTY_DISCOVERED_SSH_HOSTS: ReadonlyArray<DesktopDiscoveredSshHost> = [];
// known_hosts can list one host on several ports. Its own bracketed form keeps an IPv6
// host's port separate from the address; no portless known_hosts entry has that form.
const sshHostSuggestionValue = (target: DesktopDiscoveredSshHost) =>
  target.port === null ? target.alias : `[${target.alias}]:${target.port}`;

/** The user agreed to set up remote access there, and it was or may have been turned on. */
const changedRemote = (answer: DesktopSshPairResult) =>
  "remoteSetUp" in answer ? answer.remoteSetUp : answer.type === "failed" && answer.partlySetUp;

export function AddEnvironmentDialog({
  open,
  prefill = null,
  routeTarget,
  pairAgain = false,
  error,
  savedEnvironments,
  onOpenChange,
  onErrorChange,
}: {
  readonly open: boolean;
  /** A machine the user chose elsewhere to pair with; they supply only the pairing code. */
  readonly prefill?: AddEnvironmentPrefill | null;
  readonly routeTarget: EnvironmentPresentation | null;
  /** `routeTarget` removed this device, which pairs again with a new encrypted pairing link. */
  readonly pairAgain?: boolean;
  readonly error: string | null;
  readonly savedEnvironments: ReadonlyArray<EnvironmentPresentation>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onErrorChange: (error: string | null) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const desktopBridge = window.desktopBridge;
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const connectPairing = useAtomCommand(connectPairingAtom, { reportFailure: false });
  const connectRtcPairing = useAtomCommand(connectRtcPairingAtom, { reportFailure: false });
  const removeRoute = useAtomCommand(environmentCatalog.removeRoute, "Remove route");
  const savedDesktopSshEnvironmentKeys = (() => {
    const keys = new Set<string>();
    for (const environment of savedEnvironments) {
      for (const target of connectionRoutes(environment.entry).map(routeSshTarget)) {
        if (target === null) continue;
        keys.add(target.alias);
        keys.add(formatDesktopSshTarget(target));
      }
    }
    return keys;
  })();
  const pairAgainSshTarget =
    pairAgain && routeTarget && desktopBridge ? savedSshTarget(routeTarget.entry) : null;
  const needsEncryptedPairing =
    routeTarget !== null &&
    connectionRoutes(routeTarget.entry).every((route) => isRetiredRoute(route));
  const initialMode = pairAgainSshTarget === null ? "remote" : "ssh";
  const initialSshFields = {
    host: pairAgainSshTarget?.alias ?? "",
    username: pairAgainSshTarget?.username ?? "",
    port: pairAgainSshTarget?.port?.toString() ?? "",
  };
  const [savedBackendMode, setSavedBackendMode] = useState<"remote" | "ssh">(initialMode);
  const [sshStep, setSshStep] = useState<{
    readonly target: DesktopSshEnvironmentTarget;
    readonly result: SshPairingStepResult;
  } | null>(null);
  const linkOnly = pairAgain || DIRECT_PAIRING_REFUSAL !== null;
  const initialHost = linkOnly ? "" : (prefill?.host ?? "");
  const [savedBackendHost, setSavedBackendHost] = useState(initialHost);
  const [savedBackendPairingCode, setSavedBackendPairingCode] = useState("");
  // Null until edited; the default is read only once an RTC link is pasted.
  const [rtcDeviceLabel, setRtcDeviceLabel] = useState<string | null>(null);
  const deviceLabel = rtcDeviceLabel ?? defaultDeviceLabel(currentClientMetadata());
  const rtcPairingLink = parseRtcPairingLink(savedBackendHost.trim());
  const [savedBackendSshHost, setSavedBackendSshHost] = useState(initialSshFields.host);
  const [savedBackendSshUsername, setSavedBackendSshUsername] = useState(initialSshFields.username);
  const [savedBackendSshPort, setSavedBackendSshPort] = useState(initialSshFields.port);
  const [sshHostSuggestionsOpen, setSshHostSuggestionsOpen] = useState(false);
  const highlightedSshHostRef = useRef<DesktopDiscoveredSshHost | undefined>(undefined);
  const [isAddingSavedBackend, setIsAddingSavedBackend] = useState(false);
  const savedBackendSessionRef = useRef(0);
  const isSshDiscoveryActive = desktopBridge !== undefined && open && savedBackendMode === "ssh";
  const desktopSshHosts = useEnvironmentQuery(
    isSshDiscoveryActive ? desktopSshHostsStateAtom : null,
    useMessages(),
  );
  // The discovery atom is kept alive across dialog opens, so re-read SSH config
  // each time the SSH tab is shown; stale hosts stay visible while it refreshes.
  const refreshDesktopSshHosts = desktopSshHosts.refresh;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rereads desktop SSH config through the bridge each time the SSH tab is shown
  useEffect(() => {
    if (isSshDiscoveryActive) refreshDesktopSshHosts();
  }, [isSshDiscoveryActive, refreshDesktopSshHosts]);
  const discoveredSshHosts = desktopSshHosts.data ?? EMPTY_DISCOVERED_SSH_HOSTS;
  const unsavedDiscoveredSshHosts = discoveredSshHosts.filter((target) => {
    const address = formatDesktopSshTarget(target);
    return (
      !savedDesktopSshEnvironmentKeys.has(target.alias) &&
      (target.source === "ssh-config" || !savedDesktopSshEnvironmentKeys.has(address))
    );
  });
  const filteredDiscoveredSshHosts = filterDiscoveredSshHosts(
    unsavedDiscoveredSshHosts,
    savedBackendSshHost,
  );
  const isLoadingDiscoveredSshHosts = desktopSshHosts.isPending && desktopSshHosts.data === null;
  const discoveredSshHostsError = desktopSshHosts.error;
  const hasSshHostSuggestionContent =
    desktopBridge !== undefined &&
    (isLoadingDiscoveredSshHosts || unsavedDiscoveredSshHosts.length > 0);
  // The link this form was last filled in with by something outside the app.
  const [outsideLink, setOutsideLink] = useState<RtcCodelessPairingLinkFragment | null>(null);
  const pairingCodeRef = useRef<HTMLInputElement>(null);
  const isCurrentLink = (link: RtcCodelessPairingLinkFragment | null) =>
    link !== null &&
    (rtcPairingLink._tag === "Valid" || rtcPairingLink._tag === "NeedsCode") &&
    isSamePairingLink(rtcPairingLink.fragment, link);
  const fromOutside = isCurrentLink(outsideLink);
  const takeOpenedLink = useEffectEvent((link: string | null) => {
    if (link === null) return;
    const parsed = parseRtcPairingLink(link);
    if (parsed._tag !== "Valid" && parsed._tag !== "NeedsCode") return;
    const target = routeTarget ?? prefill;
    if (target !== null && (!open || parsed.fragment.env !== target.environmentId)) {
      // For another machine than this form's. The owner drops its target, which mounts a new form
      // that takes the link.
      onOpenChange(true);
      return;
    }
    appAtomRegistry.set(openedPairingLinkAtom, null);
    // Always set together: links can arrive faster than renders, and the form must never show one
    // without saying where it came from.
    setOutsideLink(parsed.fragment);
    setSavedBackendHost(link);
    setSavedBackendMode("remote");
    setSshStep(null);
    onErrorChange(null);
    // A code belongs to one link.
    if (!isCurrentLink(parsed.fragment)) setSavedBackendPairingCode("");
    if (!open) onOpenChange(true);
  });
  // What SSH pairing answered is said nowhere else, so a link doesn't replace it either.
  const holdsOpenedLink =
    isAddingSavedBackend || sshStep !== null || (savedBackendMode === "ssh" && error !== null);
  const linkIsWaiting = useAtomValue(openedPairingLinkAtom) !== null && holdsOpenedLink;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the links the system opens the app with; one that arrives during a pairing waits for it to end
  useEffect(() => {
    if (holdsOpenedLink) return;
    return appAtomRegistry.subscribe(openedPairingLinkAtom, takeOpenedLink, { immediate: true });
  }, [holdsOpenedLink]);
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setOutsideLink(null);
      savedBackendSessionRef.current += 1;
      setSavedBackendMode(initialMode);
      setSshStep(null);
      setSavedBackendHost(initialHost);
      setSavedBackendPairingCode("");
      setRtcDeviceLabel(null);
      setSavedBackendSshHost(initialSshFields.host);
      setSavedBackendSshUsername(initialSshFields.username);
      setSavedBackendSshPort(initialSshFields.port);
    }
    onOpenChange(nextOpen);
  };
  const pairWithLink = async (
    link: Extract<typeof rtcPairingLink, { _tag: "Valid" | "NeedsCode" }>,
    pairingInput: { readonly pairingLink: string; readonly pairingCode?: string },
    expected: Pick<EnvironmentPresentation, "environmentId"> | null,
    sshTarget?: DesktopSshEnvironmentTarget,
  ) => {
    const saved = savedEnvironments.find(
      (environment) => environment.environmentId === link.fragment.env,
    )?.entry;
    const savedEncrypted = savedEncryptedPairingLabel(saved);
    if (
      savedEncrypted !== null &&
      (await requestConfirmDialog(
        sshTarget === undefined
          ? gt`Replace the encrypted pairing for ${{ environment: savedEncrypted }}?`
          : gt`${{ host: sshTarget.alias }} says it is ${{ environment: savedEncrypted }}. Replace the encrypted pairing for ${{ environment: savedEncrypted }}?`,
        { variant: "destructive" },
      )) !== true
    ) {
      return null;
    }
    const label = deviceLabel.trim();
    const result = await connectRtcPairing({
      ...pairingInput,
      ...(sshTarget === undefined ? {} : { sshTarget }),
      ...(label ? { label } : {}),
      ...(expected ? { expectedEnvironmentId: expected.environmentId } : {}),
      ...(savedEncrypted === null ? {} : { replaceRtcPairing: true }),
    });
    if (result._tag === "Success" && expected && saved) {
      // Its new route replaces the ones that can't connect anymore.
      for (const route of connectionRoutes(saved)) {
        if (!isRetiredRoute(route)) continue;
        await removeRoute({
          environmentId: expected.environmentId,
          routeId: connectionRouteId(route.target),
        });
      }
    }
    return { result, replaced: savedEncrypted !== null };
  };

  const connectSavedBackendSshTarget = async (target: DesktopSshEnvironmentTarget) => {
    if (!desktopBridge) return;
    const chosen = routeTarget ?? prefill;
    setIsAddingSavedBackend(true);
    const savedTunnel = chosen
      ? undefined
      : (findSavedSshTunnel(savedEnvironments, target) ??
        (await findSavedSshTunnelByAddress(savedEnvironments, target, (alias) =>
          desktopBridge.resolveSshHost(alias),
        )));
    if (
      savedTunnel !== undefined &&
      (await requestConfirmDialog(
        gt`${{ host: target.alias }} is already saved as ${{ environment: savedTunnel.label }}, with an SSH tunnel F10 no longer uses. Pair ${{ environment: savedTunnel.label }} again?`,
      )) !== true
    ) {
      setIsAddingSavedBackend(false);
      return;
    }
    const expected = chosen ?? savedTunnel ?? null;
    const session = savedBackendSessionRef.current;
    const current = () => session === savedBackendSessionRef.current;
    const label = deviceLabel.trim();
    onErrorChange(null);
    let answer: DesktopSshPairResult;
    try {
      answer = await desktopBridge.pairSshEnvironment({
        target,
        ...(label ? { label } : {}),
      });
    } catch (error) {
      if (current()) {
        setSshStep(null);
        onErrorChange(formatDesktopSshConnectionError(error, m));
      }
      setIsAddingSavedBackend(false);
      return;
    }
    if (!current()) {
      setIsAddingSavedBackend(false);
      if (changedRemote(answer)) {
        toastManager.add({
          type: "warning",
          title: gt`Setup on ${{ host: target.alias }} didn't finish`,
          description: gt`The dialog was closed after you agreed to it. Remote access may be on there, but this device isn't paired. Add the environment again to pair it.`,
        });
      }
      return;
    }
    if (answer.type !== "paired") {
      if (answer.type === "setup-cancelled") {
        setSshStep(null);
      } else if (answer.type === "ssh-password-prompt-cancelled") {
        setSshStep(null);
        onErrorChange(answer.message);
      } else {
        setSshStep({ target, result: answer });
      }
      setIsAddingSavedBackend(false);
      return;
    }

    setSshStep(null);
    const link = parseRtcPairingLink(answer.pairingLink);
    if (link._tag !== "Valid") {
      onErrorChange(m(INVALID_RTC_PAIRING_LINK));
      setIsAddingSavedBackend(false);
      return;
    }
    if (expected && link.fragment.env !== expected.environmentId) {
      onErrorChange(
        gt`${{ host: target.alias }} runs a different environment than ${{ environment: expected.label }}. Add it as a new environment, and remove ${{ environment: expected.label }} if it no longer exists.`,
      );
      setIsAddingSavedBackend(false);
      return;
    }
    const paired = await pairWithLink(link, { pairingLink: answer.pairingLink }, expected, target);
    setIsAddingSavedBackend(false);
    if (paired === null || !current()) return;
    if (paired.result._tag === "Failure") {
      if (!isAtomCommandInterrupted(paired.result)) {
        onErrorChange(formatDesktopSshConnectionError(squashAtomCommandFailure(paired.result), m));
      }
      return;
    }
    handleOpenChange(false);
    toastManager.add({
      type: "success",
      title: gt`Environment connected`,
      description: gt`This device is paired with ${{ host: expected?.label ?? target.alias }} and connects to it directly, end-to-end encrypted.`,
    });
  };

  const handleAddSavedBackend = async () => {
    if (savedBackendMode === "ssh") {
      let target: DesktopSshEnvironmentTarget;
      try {
        target = parseManualDesktopSshTarget(
          {
            host: savedBackendSshHost,
            username: savedBackendSshUsername,
            port: savedBackendSshPort,
          },
          m,
        );
      } catch (error) {
        onErrorChange(formatDesktopSshConnectionError(error, m));
        return;
      }

      await connectSavedBackendSshTarget(target);
      return;
    }

    setIsAddingSavedBackend(true);
    onErrorChange(null);
    const session = savedBackendSessionRef.current;
    let remotePairingInput: ReturnType<typeof parseRemotePairingFields>;
    try {
      remotePairingInput = parseRemotePairingFields(
        {
          host: savedBackendHost,
          pairingCode: savedBackendPairingCode,
        },
        m,
      );
    } catch (error) {
      const message =
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : gt`Failed to add backend.`;
      onErrorChange(message);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not add backend`,
          description: message,
        }),
      );
      setIsAddingSavedBackend(false);
      return;
    }

    const expected = routeTarget ?? prefill;
    const expectedEnvironment = expected ? { expectedEnvironmentId: expected.environmentId } : {};
    const paired =
      remotePairingInput.kind === "rtc"
        ? rtcPairingLink._tag === "Valid" || rtcPairingLink._tag === "NeedsCode"
          ? await pairWithLink(
              rtcPairingLink,
              {
                pairingLink: remotePairingInput.pairingLink,
                ...(remotePairingInput.pairingCode === undefined
                  ? {}
                  : { pairingCode: remotePairingInput.pairingCode }),
              },
              expected,
            )
          : null
        : {
            result: await connectPairing({
              host: remotePairingInput.host,
              pairingCode: remotePairingInput.pairingCode,
              ...expectedEnvironment,
            }),
            replaced: false,
          };
    if (paired === null) {
      setIsAddingSavedBackend(false);
      return;
    }
    const { result } = paired;
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        const message =
          error instanceof Error
            ? (thrownErrorMessage(error, m) ?? error.message)
            : gt`Failed to add backend.`;
        onErrorChange(message);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not add backend`,
            description: message,
          }),
        );
      }
      setIsAddingSavedBackend(false);
      return;
    }

    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    handleOpenChange(false);
    toastManager.add(
      routeTarget && paired.replaced
        ? {
            type: "success",
            title: gt`Encrypted pairing replaced`,
            description: gt`${{ environment: routeTarget.label }} connects with the new pairing.`,
          }
        : routeTarget
          ? {
              type: "success",
              title: gt`Route added`,
              description: gt`${{ environment: routeTarget.label }} now has another way to connect.`,
            }
          : {
              type: "success",
              title: gt`Backend added`,
              description: gt`The environment is saved and will reconnect on app startup.`,
            },
    );
    setIsAddingSavedBackend(false);
  };

  const handleSavedBackendSshFieldKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && savedBackendSshHost.trim().length > 0) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSelectSshHostSuggestion = async (target: DesktopDiscoveredSshHost) => {
    if (isAddingSavedBackend || !desktopBridge) return;

    const session = savedBackendSessionRef.current;
    setIsAddingSavedBackend(true);
    onErrorChange(null);
    setSavedBackendSshHost(target.alias);
    let resolved: DesktopSshEnvironmentTarget;
    try {
      resolved = await desktopBridge.resolveSshHost(target.alias);
    } catch (error) {
      if (session === savedBackendSessionRef.current) {
        onErrorChange(formatDesktopSshConnectionError(error, m));
      }
      setIsAddingSavedBackend(false);
      return;
    }
    if (session !== savedBackendSessionRef.current) {
      setIsAddingSavedBackend(false);
      return;
    }
    if (target.port !== null) resolved = { ...resolved, port: target.port };
    setSavedBackendSshUsername(resolved.username ?? "");
    setSavedBackendSshPort(resolved.port === null ? "" : String(resolved.port));
    await connectSavedBackendSshTarget(resolved);
  };

  const handleSavedBackendSshHostKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;

    const isSshHostPopupVisible = sshHostSuggestionsOpen && hasSshHostSuggestionContent;
    if (isSshHostPopupVisible) {
      const command = resolveShortcutCommand(event, keybindings, {
        platform: navigator.platform,
        context: { modelPickerOpen: false },
      });
      const index = threadJumpIndexFromCommand(command ?? "");
      const target = index === null ? undefined : filteredDiscoveredSshHosts[index];
      if (target) {
        event.preventDefault();
        event.stopPropagation();
        setSshHostSuggestionsOpen(false);
        void handleSelectSshHostSuggestion(target);
        return;
      }

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    const hasHighlightedSshHost =
      isSshHostPopupVisible && highlightedSshHostRef.current !== undefined;
    if (
      !event.defaultPrevented &&
      !hasHighlightedSshHost &&
      event.key === "Enter" &&
      savedBackendSshHost.trim().length > 0
    ) {
      event.preventDefault();
      void handleAddSavedBackend();
    }
  };

  const handleSavedBackendHostChange = (value: string) => {
    const parsedPairingUrl = linkOnly ? null : parsePairingUrlFields(value);
    if (parsedPairingUrl) {
      setSavedBackendHost(parsedPairingUrl.host);
      setSavedBackendPairingCode(parsedPairingUrl.pairingCode);
      return;
    }
    // A code belongs to one encrypted link; the next link has its own.
    if (rtcPairingLink._tag === "NeedsCode" && value.trim() !== savedBackendHost.trim()) {
      setSavedBackendPairingCode("");
    }
    setSavedBackendHost(value);
  };
  const renderConnectionModeCard = (input: {
    readonly mode: "remote" | "ssh";
    readonly title: string;
    readonly description: string;
    readonly icon?: ReactNode;
  }) => {
    const selected = savedBackendMode === input.mode;
    return (
      <button
        type="button"
        aria-pressed={selected}
        className={cn(
          "group flex min-h-24 items-start gap-3 rounded-lg border p-4 text-left",
          selected
            ? "border-primary/50 bg-primary/5 forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2 forced-colors:focus-visible:outline-4 forced-colors:focus-visible:-outline-offset-4"
            : "border-border/60 hover:bg-muted/40",
        )}
        disabled={isAddingSavedBackend}
        onClick={() => {
          if (!selected) onErrorChange(null);
          setSshStep(null);
          setSavedBackendMode(input.mode);
        }}
      >
        {input.icon ? (
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-md border",
              selected
                ? "border-primary/30 bg-primary/10 text-primary"
                : "border-border/70 bg-background text-muted-foreground group-hover:text-foreground",
            )}
          >
            {input.icon}
          </span>
        ) : null}
        <span className="min-w-0">
          <span className="block text-sm font-medium text-foreground">{input.title}</span>
          <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">
            {input.description}
          </span>
        </span>
      </button>
    );
  };

  const renderRtcPairingFields = (ntfyHost: string) => (
    <div className="space-y-3 rounded-lg border border-border/60 p-3">
      <div className="flex items-start gap-2">
        <LockIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        <p className="text-xs leading-relaxed text-muted-foreground">
          <T>
            End-to-end encrypted pairing. Signaling goes through{" "}
            <span className="font-medium text-foreground">
              <Var>{ntfyHost}</Var>
            </span>
            , which can't read the connection.
          </T>{" "}
          {desktopRenderFramesSupported() ? (
            <T>Not available over it yet: MCP apps and device streams that only offer WebRTC.</T>
          ) : (
            <T>
              Not available over it yet: HTML renders and HTML file previews, MCP apps, and device
              streams that only offer WebRTC.
            </T>
          )}
        </p>
      </div>
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          <T>This device's name</T>
        </span>
        <Input
          value={deviceLabel}
          onChange={(event) => setRtcDeviceLabel(event.target.value)}
          maxLength={80}
          disabled={isAddingSavedBackend}
          spellCheck={false}
        />
        <span className="mt-1 block text-2xs text-muted-foreground">
          <T>Used when the pairing link has no label.</T>
        </span>
      </label>
    </div>
  );
  const renderRemoteFields = () => (
    <div className="space-y-3">
      <HostedTrustNotice />
      {fromOutside ? (
        <Alert variant="warning">
          <AlertDescription>
            <T>
              Another app, such as your browser, opened this link. Pairing adds the environment it
              names to this device. Continue only if you trust whoever sent it.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
      <div
        className={cn(
          "grid gap-3",
          rtcPairingLink._tag === "NotRtc" && !linkOnly && "sm:grid-cols-[minmax(0,1fr)_10rem]",
        )}
      >
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            {rtcPairingLink._tag === "NotRtc" && !linkOnly ? (
              <T>Host or pairing link</T>
            ) : (
              <T>Encrypted pairing link</T>
            )}
          </span>
          <Input
            {...(rtcPairingLink._tag === "NotRtc" && !linkOnly
              ? {}
              : { "data-broadcast-field": "" })}
            value={savedBackendHost}
            onChange={(event) => handleSavedBackendHostChange(event.target.value)}
            placeholder={
              pairAgain
                ? gt`Paste the new pairing link`
                : linkOnly
                  ? gt`Paste the pairing link`
                  : "backend.example.com"
            }
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
        </label>
        {rtcPairingLink._tag === "NotRtc" && !linkOnly ? (
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Pairing code</T>
            </span>
            <Input
              data-broadcast-field
              value={savedBackendPairingCode}
              onChange={(event) => setSavedBackendPairingCode(event.target.value)}
              placeholder={gt`PAIRCODE`}
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
        ) : null}
      </div>
      {rtcPairingLink._tag === "NeedsCode" ? (
        <label className="block">
          <span className="mb-1.5 block text-xs font-medium text-foreground">
            <T>Pairing code</T>
          </span>
          <Input
            ref={pairingCodeRef}
            data-broadcast-field
            value={savedBackendPairingCode}
            onChange={(event) => setSavedBackendPairingCode(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void handleAddSavedBackend();
            }}
            placeholder={PAIRING_CODE_PLACEHOLDER}
            autoComplete="off"
            disabled={isAddingSavedBackend}
            spellCheck={false}
          />
          <span className="mt-1 block text-2xs text-muted-foreground">{m(PAIRING_CODE_HINT)}</span>
        </label>
      ) : null}
      {rtcPairingLink._tag === "Valid" || rtcPairingLink._tag === "NeedsCode" ? (
        renderRtcPairingFields(new URL(rtcPairingLink.fragment.nt).host)
      ) : rtcPairingLink._tag !== "NotRtc" ? (
        <p className="text-xs text-destructive">{m(rtcPairingLinkRefusal(rtcPairingLink))}</p>
      ) : linkOnly ? null : (
        <div>
          <span className="mt-1 block text-2xs text-muted-foreground">
            <T>Paste a full pairing URL here to fill both fields automatically.</T>
          </span>
        </div>
      )}
    </div>
  );
  const renderRemoteModeBody = () => (
    <div className="space-y-4">
      {renderRemoteFields()}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <Button
        variant="outline"
        className="w-full"
        disabled={isAddingSavedBackend}
        onClick={() => void handleAddSavedBackend()}
      >
        <PlusIcon className="size-3.5" />
        {isAddingSavedBackend
          ? gt`Adding…`
          : routeTarget && pairAgain
            ? gt`Pair again`
            : routeTarget
              ? gt`Add route`
              : gt`Add environment`}
      </Button>
    </div>
  );
  const renderSshFields = () => (
    <div className="space-y-4">
      <div className="space-y-3">
        <div className="block">
          <label
            htmlFor="saved-backend-ssh-host"
            className="mb-1.5 block text-xs font-medium text-foreground"
          >
            <T>SSH host or alias</T>
          </label>
          <Autocomplete
            items={filteredDiscoveredSshHosts}
            itemToStringValue={sshHostSuggestionValue}
            mode="none"
            openOnInputClick
            open={sshHostSuggestionsOpen}
            onOpenChange={setSshHostSuggestionsOpen}
            onItemHighlighted={(target) => {
              highlightedSshHostRef.current = target;
            }}
            value={savedBackendSshHost}
            onValueChange={(value, eventDetails) => {
              setSavedBackendSshHost(value);
              if (eventDetails.reason !== "item-press") return;

              const target = filteredDiscoveredSshHosts.find(
                (host) => sshHostSuggestionValue(host) === value,
              );
              if (target) void handleSelectSshHostSuggestion(target);
            }}
          >
            <AutocompleteInput
              id="saved-backend-ssh-host"
              onKeyDown={handleSavedBackendSshHostKeyDown}
              placeholder={gt`Search hosts or type devbox`}
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
            {hasSshHostSuggestionContent ? (
              <AutocompletePopup>
                {isLoadingDiscoveredSshHosts ? (
                  <div className="px-3 py-2 text-xs text-muted-foreground">
                    <T>Loading hosts…</T>
                  </div>
                ) : filteredDiscoveredSshHosts.length > 0 ? (
                  <AutocompleteList scrollAreaClassName="max-h-72">
                    {filteredDiscoveredSshHosts.map((target, index) => {
                      const address = formatDesktopSshTarget(target);
                      const shortcutCommand = index < 9 ? threadJumpCommandForIndex(index) : null;
                      const shortcutLabel = shortcutCommand
                        ? shortcutLabelForCommand(keybindings, shortcutCommand, navigator.platform)
                        : null;
                      return (
                        <AutocompleteItem
                          key={`${target.alias}:${target.hostname}:${target.port ?? ""}`}
                          value={target}
                          className="h-8 min-h-8 whitespace-nowrap"
                        >
                          <span className="min-w-0 truncate text-sm font-medium">
                            {target.alias}
                          </span>
                          {address !== target.alias ? (
                            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                              {address}
                            </span>
                          ) : (
                            <span className="flex-1" />
                          )}
                          {shortcutLabel ? (
                            <CommandShortcut className="shrink-0">{shortcutLabel}</CommandShortcut>
                          ) : null}
                        </AutocompleteItem>
                      );
                    })}
                  </AutocompleteList>
                ) : (
                  <AutocompleteEmpty className="break-all">
                    <T>
                      No hosts match "<Var>{savedBackendSshHost.trim()}</Var>".
                    </T>
                  </AutocompleteEmpty>
                )}
              </AutocompletePopup>
            ) : null}
          </Autocomplete>
        </div>
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_7rem]">
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Username</T>
            </span>
            <Input
              value={savedBackendSshUsername}
              onChange={(event) => setSavedBackendSshUsername(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="root"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
          <label className="block">
            <span className="mb-1.5 block text-xs font-medium text-foreground">
              <T>Port</T>
            </span>
            <Input
              value={savedBackendSshPort}
              onChange={(event) => setSavedBackendSshPort(event.target.value)}
              onKeyDown={handleSavedBackendSshFieldKeyDown}
              placeholder="22"
              inputMode="numeric"
              disabled={isAddingSavedBackend}
              spellCheck={false}
            />
          </label>
        </div>
        {error || discoveredSshHostsError ? (
          <Alert variant="error">
            <AlertDescription>{error ?? discoveredSshHostsError}</AlertDescription>
          </Alert>
        ) : null}
        <Button
          variant="outline"
          className="w-full"
          disabled={isAddingSavedBackend}
          onClick={() => void handleAddSavedBackend()}
        >
          <PlusIcon className="size-3.5" />
          {isAddingSavedBackend
            ? gt`Adding…`
            : routeTarget && pairAgain
              ? gt`Pair again`
              : routeTarget
                ? gt`Add route`
                : gt`Add environment`}
        </Button>
      </div>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <SharedTooltipTrigger
        render={
          <DialogTrigger
            render={
              <Button size="xs" variant="ghost-muted" aria-label={gt`Add environment`}>
                <PlusIcon className="size-3" />
                <span>
                  <T>Add environment</T>
                </span>
              </Button>
            }
          />
        }
        label={
          <>
            <T>Add environment</T>
          </>
        }
      />
      <DialogPopup
        className="max-h-[80dvh] sm:max-w-3xl"
        {...(fromOutside && rtcPairingLink._tag === "NeedsCode"
          ? { initialFocus: pairingCodeRef }
          : {})}
      >
        <DialogHeader>
          <DialogTitle>
            {routeTarget && pairAgain
              ? gt`Pair again with ${{ environment: routeTarget.label }}`
              : routeTarget
                ? gt`Add a route to ${{ environment: routeTarget.label }}`
                : prefill
                  ? gt`Connect to ${{ environment: prefill.label }}`
                  : gt`Add Environment`}
          </DialogTitle>
          <DialogDescription>
            {routeTarget && pairAgainSshTarget !== null
              ? gt`F10 no longer connects through an SSH tunnel. Pair with ${{ environment: routeTarget.label }} again over SSH: F10 then connects to it directly, end-to-end encrypted. The new pairing replaces the saved SSH connection.`
              : routeTarget && pairAgain
                ? needsEncryptedPairing
                  ? gt`F10 now only connects end-to-end encrypted. On ${{ environment: routeTarget.label }}, create an encrypted pairing link in Settings → Sharing & access and paste it here. It replaces the saved direct connection.`
                  : gt`${{ environment: routeTarget.label }} removed this device. Create a new encrypted pairing link in its Settings → Sharing & access and paste it here. It replaces this device's old pairing.`
                : routeTarget
                  ? linkOnly
                    ? gt`Paste an encrypted pairing link from this machine. It replaces any encrypted pairing this device already has with it.`
                    : gt`Pair this machine again over another address, such as its Tailscale name. It joins the existing routes instead of adding a second machine.`
                  : prefill
                    ? linkOnly
                      ? gt`Create an encrypted pairing link on ${{ environment: prefill.label }}, in its Settings → Sharing & access, and paste it here.`
                      : gt`Create a pairing code on ${{ environment: prefill.label }}, in its Settings → Sharing & access or with \`t3 auth pairing create\`, and enter it here.`
                    : gt`Pair another environment to this client.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {linkIsWaiting ? (
              <Alert role="status">
                <AlertDescription>
                  <T>
                    A pairing link was opened. It is filled in here once you are done with this.
                  </T>
                </AlertDescription>
                {isAddingSavedBackend ? null : (
                  <AlertAction>
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        setSshStep(null);
                        onErrorChange(null);
                      }}
                    >
                      <T>Use the link now</T>
                    </Button>
                  </AlertAction>
                )}
              </Alert>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              {renderConnectionModeCard({
                mode: "remote",
                title: gt`Remote link`,
                description: linkOnly
                  ? gt`Paste an encrypted pairing link.`
                  : gt`Enter a host and pairing code, or paste a pairing link.`,
                icon: <ChevronsLeftRightEllipsisIcon aria-hidden className="size-4" />,
              })}
              {desktopBridge
                ? renderConnectionModeCard({
                    mode: "ssh",
                    title: SSH_PROTOCOL_NAME,
                    description: gt`Pair over SSH with a machine that runs F10. After that, F10 connects to it directly, not through SSH.`,
                    icon: <TerminalIcon aria-hidden className="size-4" />,
                  })
                : null}
            </div>
            <AnimatedHeight>
              {savedBackendMode === "remote" ? (
                renderRemoteModeBody()
              ) : sshStep === null ? (
                renderSshFields()
              ) : (
                <SshPairingStep
                  host={sshStep.target.alias}
                  result={sshStep.result}
                  busy={isAddingSavedBackend}
                  onRetry={() => void connectSavedBackendSshTarget(sshStep.target)}
                  onBack={() => setSshStep(null)}
                />
              )}
            </AnimatedHeight>
          </div>
        </DialogPanel>
      </DialogPopup>
    </Dialog>
  );
}
