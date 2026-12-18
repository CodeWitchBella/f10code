import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthGrantScope,
  DEFAULT_RTC_STUN_URL,
  type EnvironmentId,
  isAllowedRtcServiceUrl,
  isRtcStunUrl,
  rtcStunUrlProblem,
  type RtcSignalingCheck,
  type RtcSignalingCheckId,
  type RtcSignalingError,
  type RtcSignalingFailureCategory,
  type RtcSignalingStatus,
  type RtcSignalingSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { CheckIcon, ChevronRightIcon, CopyIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { m as resolveMessage } from "~/i18n/messages";
import { cn } from "~/lib/utils";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel } from "~/timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { DraftInput } from "../ui/draft-input";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { PairingAccessFields } from "./AuthorizedClientsSettings";
import {
  generateRtcTopicPrefix,
  ntfySetupCommands,
  rtcTestHitRateLimit,
} from "./RtcRemoteAccessSettings.logic";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const TOPIC_PREFIX_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const FIELD_CLASSNAME = "w-full max-w-full @min-[32rem]/settings-row:w-[min(20rem,50cqw)]";

const CHECK_LABELS: Record<RtcSignalingCheckId, Msg | string> = {
  reach: msg("The ntfy server answers"),
  "env-subscribe": msg("The token reads this environment's mailboxes"),
  "anon-publish-mailbox": msg("Anyone can post to a mailbox"),
  "env-publish-reply": msg("The token posts replies"),
  "anon-read-reply": msg("Anyone can read a reply"),
  "anon-read-mailbox-denied": msg("Others cannot read mailboxes"),
  "anon-publish-reply-denied": msg("Others cannot post replies"),
  "body-limit": msg("Large messages and attachments are refused"),
  "no-cache": msg("Messages are not kept for later readers"),
};

const FAILURE_LABELS: Record<RtcSignalingFailureCategory, Msg | string> = {
  unreachable: msg("the ntfy server cannot be reached"),
  unauthorized: msg("ntfy rejected the token"),
  forbidden: msg("the token lacks access to this topic prefix"),
  protocol: msg("ntfy answered unexpectedly"),
  rate_limited: msg("ntfy rate limit hit, wait a minute"),
  keys_unavailable: msg("this environment's encryption keys could not be loaded"),
};

const SIGNALING_ERRORS: Record<RtcSignalingError["reason"], Msg | string> = {
  not_enabled: msg("Turn on end-to-end encrypted remote access first."),
  not_configured: msg("Set the ntfy URL and token first."),
  web_app_url_missing: msg("Set the web app URL first."),
  web_app_url_invalid: msg("The web app URL must use HTTPS."),
  unavailable: msg("Signaling is not live. Check the status above."),
  pairing_link_failed: msg("The pairing link could not be created."),
};

function isRtcSignalingError(error: unknown): error is RtcSignalingError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { _tag?: unknown })._tag === "RtcSignalingError"
  );
}

function commandErrorMessage(error: unknown, fallback: string, m: ReturnType<typeof useMessages>) {
  if (isRtcSignalingError(error)) {
    return error.category === "rate_limited"
      ? m(FAILURE_LABELS.rate_limited)
      : m(SIGNALING_ERRORS[error.reason]);
  }
  return error instanceof Error
    ? (thrownErrorMessage(error, resolveMessage) ?? fallback)
    : fallback;
}

function useSignalingStatusText(status: RtcSignalingStatus): string {
  const gt = useGT();
  const m = useMessages();
  const failure = status.lastFailure
    ? m(FAILURE_LABELS[status.lastFailure.category]) +
      (status.lastFailure.httpStatus === undefined ? "" : ` (${status.lastFailure.httpStatus})`)
    : null;
  if (!status.enabled) return gt`Off.`;
  if (!status.configured) return gt`Not set up: add the ntfy URL and token.`;
  // Offers are dropped until the WebRTC peer process runs, whatever ntfy is doing.
  if (status.transportUnavailable === true) {
    if (status.transportUnsupported === true) {
      return gt`Encrypted connections need a Linux server (x64 or arm64).`;
    }
    return gt`Encrypted transport could not start.`;
  }
  if (status.transportStarting === true) {
    return gt`Encrypted transport is starting…`;
  }
  switch (status.subscription) {
    case "off":
    case "connecting":
      return gt`Connecting to ntfy…`;
    case "live":
      return gt`Live. Encrypted connections open: ${{ count: String(status.liveChannels) }}.`;
    case "retrying":
      return failure === null ? gt`Retrying…` : gt`Retrying: ${{ failure }}.`;
    case "stopped":
      return failure === null
        ? gt`Stopped. Change the settings to try again.`
        : gt`Stopped: ${{ failure }}. Change the settings to try again.`;
  }
}

/** The checks one Test run reports; derived ones followed from another request. */
function RtcSignalingTestResults({
  checks,
}: {
  readonly checks: ReadonlyArray<RtcSignalingCheck>;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <div className="space-y-2">
      {rtcTestHitRateLimit(checks) ? (
        <p role="alert" className="text-xs text-warning">
          <T>
            ntfy rate limit hit, wait a minute before testing again. Checks that hit it show as
            failed.
          </T>
        </p>
      ) : null}
      <ul className="grid gap-1 text-xs">
        {checks.map((check) => (
          <li
            key={check.id}
            className={cn(
              "flex items-start gap-2",
              check.ok ? "text-muted-foreground" : "text-destructive",
            )}
          >
            {check.ok ? (
              <CheckIcon aria-label={gt`Passed`} className="mt-0.5 size-3 shrink-0 text-success" />
            ) : (
              <XIcon aria-label={gt`Failed`} className="mt-0.5 size-3 shrink-0" />
            )}
            <span className={cn(check.ok && "text-foreground")}>{m(CHECK_LABELS[check.id])}</span>
            {check.httpStatus === undefined ? null : (
              <span className="font-mono">{check.httpStatus}</span>
            )}
            {check.derivedFrom === undefined ? null : (
              <span className="text-muted-foreground/70">
                {check.derivedFrom === "live-subscription"
                  ? gt`from the live subscription`
                  : gt`from another check`}
              </span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The topic prefix field: generated by default, fixed while paired devices depend on it. */
function RtcTopicPrefixField({
  value,
  saved,
  rtcDeviceCount,
  disabled,
  onCommit,
}: {
  readonly value: string;
  readonly saved: boolean;
  /** Null when this connection cannot list sessions; the server still refuses a change. */
  readonly rtcDeviceCount: number | null;
  readonly disabled: boolean;
  readonly onCommit: (next: string) => void;
}) {
  const gt = useGT();
  const locked = rtcDeviceCount !== null && rtcDeviceCount > 0;
  const [invalid, setInvalid] = useState(false);
  return (
    <SettingsRow
      title={<label htmlFor="rtc-topic-prefix">{gt`Topic prefix`}</label>}
      description={
        locked
          ? gt`Fixed while devices are paired over this connection (${{ count: String(rtcDeviceCount) }}). Revoke them under Authorized clients to change it.`
          : saved
            ? gt`The token's ntfy access must cover topics with this prefix.`
            : gt`Generated for this environment and saved with your first change here.`
      }
      status={
        invalid ? (
          <span className="text-destructive">{gt`Use 1 to 32 letters, digits, - or _.`}</span>
        ) : null
      }
      control={
        <DraftInput
          id="rtc-topic-prefix"
          size="sm"
          className={FIELD_CLASSNAME}
          value={value}
          readOnly={locked}
          disabled={disabled}
          spellCheck={false}
          onCommit={(next) => {
            const trimmed = next.trim();
            const valid = TOPIC_PREFIX_PATTERN.test(trimmed);
            setInvalid(!valid);
            if (valid && trimmed !== value) onCommit(trimmed);
          }}
        />
      }
    />
  );
}

function RtcPairDeviceDialog({
  environmentId,
  delegatableScopes,
  open,
  onOpenChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const createPairingLink = useAtomCommand(authEnvironment.rtcCreatePairingLink, {
    reportFailure: false,
  });
  const [label, setLabel] = useState("");
  const [scopes, setScopes] = useState<ReadonlyArray<AuthGrantScope>>([
    ...AuthStandardClientScopes,
  ]);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{
    readonly url: string;
    readonly expiresAt: string;
  } | null>(null);
  const selectedScopes = scopes.filter((scope) => delegatableScopes.includes(scope));
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy pairing URL`,
          description: error.message,
        }),
      ),
  });

  const handleOpenChange = (next: boolean) => {
    onOpenChange(next);
    if (!next) {
      setLabel("");
      setScopes(AuthStandardClientScopes.filter((scope) => delegatableScopes.includes(scope)));
      setCreated(null);
    }
  };

  const create = async () => {
    if (selectedScopes.length === 0 || creating) return;
    setCreating(true);
    const trimmed = label.trim();
    const result = await createPairingLink({
      environmentId,
      input: { ...(trimmed ? { label: trimmed } : {}), scopes: selectedScopes },
    });
    setCreating(false);
    if (result._tag === "Success") {
      setCreated({ url: result.value.url, expiresAt: DateTime.formatIso(result.value.expiresAt) });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create pairing URL`,
          description: commandErrorMessage(
            squashAtomCommandFailure(result),
            gt`Failed to create pairing URL.`,
            m,
          ),
        }),
      );
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Pair a device (end-to-end encrypted)</T>
          </DialogTitle>
          <DialogDescription>
            {created === null ? (
              <T>
                Create a one-time link. The device that opens it pairs over an encrypted connection
                the ntfy server cannot read.
              </T>
            ) : (
              <T>
                Open this link in the F10 Code web app or desktop app on the device you want to
                pair. It works once.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {created === null ? (
            <PairingAccessFields
              label={label}
              onLabelChange={setLabel}
              scopes={scopes}
              onScopesChange={setScopes}
              delegatableScopes={delegatableScopes}
              disabled={creating}
              onSubmit={() => void create()}
            />
          ) : (
            <div className="flex flex-col items-center gap-3">
              <div className="w-fit rounded-xl bg-white p-3">
                <QRCodeSvg
                  value={created.url}
                  size={200}
                  level="L"
                  marginSize={1}
                  title={gt`Pairing link. Scan to open on another device`}
                />
              </div>
              <div className="flex w-full items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
                <code className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground">
                  {created.url}
                </code>
                <Button
                  size="xs"
                  variant="ghost"
                  className="shrink-0"
                  onClick={() => copyToClipboard(created.url, undefined)}
                >
                  {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                  {isCopied ? gt`Copied` : gt`Copy link`}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                {formatExpiresInLabel(created.expiresAt, nowMs, m)}
              </p>
            </div>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          {created === null ? (
            <>
              <Button variant="outline" disabled={creating} onClick={() => handleOpenChange(false)}>
                <T>Cancel</T>
              </Button>
              <Button
                disabled={creating || selectedScopes.length === 0}
                onClick={() => void create()}
              >
                {creating ? gt`Creating…` : gt`Create link`}
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={() => handleOpenChange(false)}>
              <T>Done</T>
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Experimental remote access over WebRTC, signaled through the operator's ntfy server. The
 * environment's settings need `access:write`; the server enforces each rule shown here.
 */
export function RtcRemoteAccessSettings({
  environmentId,
  canWriteAccess,
  rtcDeviceCount,
  webAppUrlSuggestion,
  delegatableScopes,
}: {
  readonly environmentId: EnvironmentId;
  readonly canWriteAccess: boolean;
  readonly rtcDeviceCount: number | null;
  readonly webAppUrlSuggestion: string | null;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const status = useEnvironmentQuery(
    authEnvironment.rtcStatus({ environmentId, input: {} }),
    m,
  ).data;
  const enabled = useEnvironmentSettings(environmentId, (s) => s.rtcRemoteAccessEnabled);
  const resolveMdns = useEnvironmentSettings(environmentId, (s) => s.rtcResolveMdns);
  const signaling: RtcSignalingSettings = useEnvironmentSettings(
    environmentId,
    (s) => s.rtcSignaling,
  );
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canTest = useAtomValue(authEnvironment.rtcTestSignaling.permissionAtom(environmentId));
  const canPair = useAtomValue(authEnvironment.rtcCreatePairingLink.permissionAtom(environmentId));
  const testSignaling = useAtomCommand(authEnvironment.rtcTestSignaling, { reportFailure: false });
  const [generatedPrefix] = useState(generateRtcTopicPrefix);
  const [ntfyUrlInvalid, setNtfyUrlInvalid] = useState(false);
  const [webAppUrlInvalid, setWebAppUrlInvalid] = useState(false);
  // Kept in the field so the user can fix it; never saved.
  const [rejectedStun, setRejectedStun] = useState<{
    readonly value: string;
    readonly problem: "format" | "local";
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [checks, setChecks] = useState<ReadonlyArray<RtcSignalingCheck> | null>(null);
  const [pairOpen, setPairOpen] = useState(false);
  const topicPrefix = signaling.topicPrefix || generatedPrefix;
  const webAppUrl = signaling.webAppUrl || webAppUrlSuggestion || "";
  const tokenConfigured = signaling.ntfyToken !== "";
  // The server tests the saved values whether or not encrypted connections are on.
  const testReady =
    tokenConfigured && signaling.topicPrefix !== "" && isAllowedRtcServiceUrl(signaling.ntfyUrl);
  const commands = ntfySetupCommands(topicPrefix);
  const statusText = useSignalingStatusText(
    status ?? { enabled, configured: false, subscription: "off", mailboxes: 0, liveChannels: 0 },
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (error) =>
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not copy commands`,
          description: error.message,
        }),
      ),
  });

  // Older servers have no RTC signaling; the subscription only succeeds on one that does.
  if (status === null) return null;

  /** Every save also keeps the generated prefix and the suggested web app URL. */
  const save = (
    rtcSignaling: Partial<Omit<RtcSignalingSettings, "ntfyToken">> & {
      readonly ntfyToken?: string;
    },
    rtcRemoteAccessEnabled?: boolean,
  ) => {
    void updateSettings({
      ...(rtcRemoteAccessEnabled === undefined ? {} : { rtcRemoteAccessEnabled }),
      rtcSignaling: {
        ...(signaling.topicPrefix ? {} : { topicPrefix: generatedPrefix }),
        ...(signaling.webAppUrl || webAppUrlSuggestion === null
          ? {}
          : { webAppUrl: webAppUrlSuggestion }),
        ...rtcSignaling,
      },
    });
  };

  const runTest = async () => {
    setTesting(true);
    const result = await testSignaling({ environmentId, input: {} });
    setTesting(false);
    if (result._tag === "Success") {
      setChecks(result.value.checks);
    } else if (!isAtomCommandInterrupted(result)) {
      setChecks(null);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not test signaling`,
          description: commandErrorMessage(
            squashAtomCommandFailure(result),
            gt`The test did not run.`,
            m,
          ),
        }),
      );
    }
  };

  return (
    <SettingsSection
      {...searchableSetting("rtc-remote-access")}
      titleAction={
        <Badge variant="warning" size="sm">
          <T>Experimental</T>
        </Badge>
      }
      description={gt`Reach this environment from paired devices over a direct encrypted connection, set up through your own ntfy server. Chats, terminals, files, images, browser previews and voice work. MCP apps and device streams that only offer WebRTC still need a direct address, and so does agent HTML in the web app.`}
    >
      <SettingsRow
        title={gt`Allow encrypted connections`}
        description={statusText}
        control={
          <Switch
            checked={enabled}
            disabled={!canWriteAccess}
            aria-label={gt`Allow end-to-end encrypted connections`}
            onCheckedChange={(next) => save({}, next)}
          />
        }
      />
      <SettingsRow
        title={<label htmlFor="rtc-ntfy-url">{gt`ntfy server`}</label>}
        description={gt`HTTPS, or http to this machine. Changing it clears the saved token.`}
        status={
          ntfyUrlInvalid ? (
            <span className="text-destructive">{gt`Enter an https:// URL.`}</span>
          ) : null
        }
        control={
          <DraftInput
            id="rtc-ntfy-url"
            size="sm"
            className={FIELD_CLASSNAME}
            value={signaling.ntfyUrl}
            placeholder="https://ntfy.example.com"
            disabled={!canWriteAccess}
            spellCheck={false}
            onCommit={(next) => {
              const trimmed = next.trim();
              const valid = trimmed === "" || isAllowedRtcServiceUrl(trimmed);
              setNtfyUrlInvalid(!valid);
              if (valid && trimmed !== signaling.ntfyUrl) save({ ntfyUrl: trimmed });
            }}
          />
        }
      />
      <SettingsRow
        title={<label htmlFor="rtc-ntfy-token">{gt`ntfy token`}</label>}
        description={
          tokenConfigured
            ? gt`The access token of this environment's ntfy user. Enter a new one to replace it.`
            : gt`The access token of this environment's ntfy user.`
        }
        control={
          <div className={cn("flex min-w-0 items-center gap-2", FIELD_CLASSNAME)}>
            <SecretInput
              id="rtc-ntfy-token"
              size="sm"
              className="min-w-0 flex-1"
              configured={tokenConfigured}
              configuredPlaceholder={gt({
                context: "a stored secret, shown in its empty field",
              })`Saved`}
              disabled={!canWriteAccess}
              value=""
              onCommit={(next) => {
                if (next.trim() !== "") save({ ntfyToken: next.trim() });
              }}
            />
            {tokenConfigured && canWriteAccess ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={gt`Clear the ntfy token`}
                onClick={() => save({ ntfyToken: "" })}
              >
                <XIcon className="size-3.5" />
              </Button>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        title={<label htmlFor="rtc-stun-url">{gt`STUN server`}</label>}
        description={gt`Lets devices behind home routers connect directly. The default is run by the F10 team. A STUN server sees the public IP addresses of this environment and its devices and when they connect, nothing inside the connection. Leave it empty for none: devices then connect only over a LAN, Tailscale or a public address.`}
        status={
          rejectedStun?.problem === "local" ? (
            <span className="text-destructive">
              {gt`Devices on other networks can't reach a STUN server on this machine or at localhost. Enter one they can reach.`}
            </span>
          ) : rejectedStun !== null ? (
            <span className="text-destructive">{gt`Enter stun:host or stun:host:port.`}</span>
          ) : signaling.stunUrl !== "" && !isRtcStunUrl(signaling.stunUrl) ? (
            <span className="text-warning">
              {gt`The saved value is not a stun: URL, so no STUN server is used.`}
            </span>
          ) : null
        }
        control={
          <div className={cn("flex min-w-0 items-center gap-2", FIELD_CLASSNAME)}>
            <DraftInput
              id="rtc-stun-url"
              size="sm"
              className="min-w-0 flex-1"
              value={rejectedStun?.value ?? signaling.stunUrl}
              placeholder={gt({ context: "an empty STUN server field" })`None`}
              disabled={!canWriteAccess}
              spellCheck={false}
              onCommit={(next) => {
                const trimmed = next.trim();
                const problem = trimmed === "" ? undefined : rtcStunUrlProblem(trimmed);
                setRejectedStun(problem === undefined ? null : { value: next, problem });
                if (problem === undefined && trimmed !== signaling.stunUrl) {
                  save({ stunUrl: trimmed });
                }
              }}
            />
            {(signaling.stunUrl !== DEFAULT_RTC_STUN_URL || rejectedStun !== null) &&
            canWriteAccess ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setRejectedStun(null);
                  save({ stunUrl: DEFAULT_RTC_STUN_URL });
                }}
              >
                <T>Use default</T>
              </Button>
            ) : null}
          </div>
        }
      />
      <RtcTopicPrefixField
        value={topicPrefix}
        saved={signaling.topicPrefix !== ""}
        rtcDeviceCount={rtcDeviceCount}
        disabled={!canWriteAccess}
        onCommit={(next) => save({ topicPrefix: next })}
      />
      <SettingsRow
        title={<label htmlFor="rtc-web-app-url">{gt`Web app URL`}</label>}
        description={
          signaling.webAppUrl === "" && webAppUrlSuggestion !== null
            ? gt`Suggested from this environment's HTTPS address and saved with your first change here. Pairing links open there.`
            : gt`The self-hosted F10 Code web app that opens pairing links. HTTPS, or http to this machine.`
        }
        status={
          webAppUrlInvalid ? (
            <span className="text-destructive">{gt`Enter an https:// URL.`}</span>
          ) : null
        }
        control={
          <DraftInput
            id="rtc-web-app-url"
            size="sm"
            className={FIELD_CLASSNAME}
            value={webAppUrl}
            placeholder="https://f10.example.com"
            disabled={!canWriteAccess}
            spellCheck={false}
            onCommit={(next) => {
              const trimmed = next.trim();
              const valid = trimmed === "" || isAllowedRtcServiceUrl(trimmed);
              setWebAppUrlInvalid(!valid);
              if (valid && trimmed !== signaling.webAppUrl) save({ webAppUrl: trimmed });
            }}
          />
        }
      />
      <SettingsRow
        title={gt`Resolve local network names (mDNS)`}
        description={gt`Browsers hide LAN addresses behind random .local names. Resolving them sends multicast DNS queries on this server's network. When off, connections rely on the browser reaching this server first, which works on a LAN, Tailscale or a public address.`}
        control={
          <Switch
            checked={resolveMdns}
            disabled={!canWriteAccess}
            aria-label={gt`Resolve local network names (mDNS)`}
            onCheckedChange={(next) => void updateSettings({ rtcResolveMdns: next })}
          />
        }
      />
      <details className="group px-3 py-2 sm:px-4">
        <summary className="flex min-h-9 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <T>ntfy server setup</T>
          <ChevronRightIcon
            aria-hidden
            className="size-3 text-muted-foreground group-open:rotate-90"
          />
        </summary>
        <div className="space-y-2 pb-1">
          <p className="text-xs text-muted-foreground">
            <T>
              Run these on the ntfy server, then paste the token it prints above. Its server.yml
              must deny access by default, keep no cache and turn attachments off.
            </T>
          </p>
          <p className="text-xs text-muted-foreground">
            <T>
              The tier gives this environment its own, higher request limits, so devices on the same
              network can't use up the budget it answers from.
            </T>
          </p>
          <div className="rounded-lg border border-border/60 bg-muted/30 p-2.5">
            <div className="flex justify-end">
              <Button
                size="xs"
                variant="ghost"
                onClick={() => copyToClipboard(commands, undefined)}
              >
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                {isCopied ? gt`Copied` : gt`Copy`}
              </Button>
            </div>
            {/* Wrapped, not scrolled: a hanging indent marks where each command continues. */}
            <div className="space-y-1 font-mono text-2xs text-foreground">
              {commands.split("\n").map((command) => (
                <code key={command} className="block pl-4 -indent-4 [overflow-wrap:anywhere]">
                  {command}
                </code>
              ))}
            </div>
          </div>
        </div>
      </details>
      <SettingsRow
        title={gt`Test signaling`}
        description={
          testReady
            ? gt`Checks the saved ntfy server, token and access rules, also while encrypted connections are off.`
            : gt`Save the ntfy server and its token first.`
        }
        control={
          <Button
            size="xs"
            variant="outline"
            disabled={!canTest || testing || !testReady}
            onClick={() => void runTest()}
          >
            {testing ? <Spinner className="size-3" /> : null}
            <T>Test</T>
          </Button>
        }
      >
        {checks === null ? null : <RtcSignalingTestResults checks={checks} />}
      </SettingsRow>
      {canPair ? (
        <SettingsRow
          title={gt`Pair a device`}
          description={
            status.transportUnavailable === true || status.transportStarting === true
              ? gt`Unavailable until the encrypted transport runs (see status above).`
              : status.subscription === "live"
                ? gt`Creates a one-time link and QR code for another device.`
                : gt`Available once signaling is live.`
          }
          control={
            <Button
              size="xs"
              variant="outline"
              disabled={
                status.subscription !== "live" ||
                status.transportUnavailable === true ||
                status.transportStarting === true
              }
              onClick={() => setPairOpen(true)}
            >
              <T>Pair a device…</T>
            </Button>
          }
        />
      ) : null}
      <RtcPairDeviceDialog
        environmentId={environmentId}
        delegatableScopes={delegatableScopes}
        open={pairOpen}
        onOpenChange={setPairOpen}
      />
    </SettingsSection>
  );
}
