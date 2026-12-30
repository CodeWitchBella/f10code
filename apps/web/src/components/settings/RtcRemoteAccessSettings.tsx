import { gatewayWarnings } from "@t3tools/client-runtime/contract-labels";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthStandardClientScopes,
  type AuthEnvironmentScope,
  type AuthGrantScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DEFAULT_RTC_NTFY_URL,
  DEFAULT_RTC_STUN_URL,
  isAllowedRtcServiceUrl,
  isRtcStunUrl,
  rtcStunUrlProblem,
  type RtcSignalingCheck,
  type RtcSignalingCheckId,
  type RtcSignalingFailureCategory,
} from "@t3tools/contracts/rtc";
import type {
  RtcGatewaySettings,
  RtcGatewaySettingsPatch,
  RtcGatewayStatus,
} from "@t3tools/contracts/rtcAuth";
import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import { isHostedWebAppUrl } from "@t3tools/shared/distribution";
import * as DateTime from "effect/DateTime";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { CheckIcon, ChevronRightIcon, CopyIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { cn } from "~/lib/utils";
import { authEnvironment } from "~/state/auth";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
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
  defaultRtcWebAppUrl,
  GATEWAY_FENCE_LABELS,
  gatewayCommandErrorMessage,
  isUnsavedByGateway,
  gatewayWarningLabel,
  generateRtcTopicPrefix,
  ntfySetupCommands,
  rtcTestHitRateLimit,
} from "./RtcRemoteAccessSettings.logic";
import { GatewayWebhookSettings } from "./GatewayWebhookSettings";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const TOPIC_PREFIX_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const FIELD_CLASSNAME = "w-full max-w-full @min-[32rem]/settings-row:w-[min(20rem,50cqw)]";

const CHECK_LABELS: Record<RtcSignalingCheckId, Msg | string> = {
  reach: msg("The ntfy server answers"),
  "env-subscribe": msg("This environment reads its mailboxes"),
  "anon-publish-mailbox": msg("Anyone can post to a mailbox"),
  "env-publish-reply": msg("This environment posts replies"),
  "anon-read-reply": msg("Anyone can read a reply"),
  "anon-read-mailbox-denied": msg("Others cannot read mailboxes"),
  "anon-publish-reply-denied": msg("Others cannot post replies"),
  "body-limit": msg("Large messages and attachments are refused"),
  retention: msg("Requests are kept for a computer that is just starting"),
};

const FAILURE_LABELS: Record<RtcSignalingFailureCategory, Msg | string> = {
  unreachable: msg("the ntfy server cannot be reached"),
  unauthorized: msg("ntfy rejected the token or requires one"),
  forbidden: msg(
    "ntfy doesn't allow this environment to read its mailboxes or to write to f10-reply-*",
  ),
  protocol: msg("ntfy answered unexpectedly"),
  rate_limited: msg("ntfy rate limit hit, try again later"),
  keys_unavailable: msg("this environment's encryption keys could not be loaded"),
};

function GatewayStatusText({ status }: { readonly status: RtcGatewayStatus }): string {
  const gt = useGT();
  const m = useMessages();
  const failure = status.lastFailure
    ? m(FAILURE_LABELS[status.lastFailure.category]) +
      (status.lastFailure.httpStatus === undefined ? "" : ` (${status.lastFailure.httpStatus})`)
    : null;
  if (!status.enabled) return gt`Off.`;
  if (!status.configured) return gt`Not set up: add the ntfy server and web app URL.`;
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
  // ntfy may keep nothing: a note, not a failure.
  const listed = checks.filter((check) => check.id !== "retention" || check.ok);
  return (
    <div className="space-y-2">
      {rtcTestHitRateLimit(checks) ? (
        <p role="alert" className="text-xs text-warning">
          <T>ntfy rate limit hit, test again later. Checks that hit it show as failed.</T>
        </p>
      ) : null}
      <ul className="grid gap-1 text-xs">
        {listed.map((check) => (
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
      {listed.length < checks.length ? (
        <p className="text-xs text-muted-foreground">
          <T>
            This ntfy server doesn't keep requests, so a computer that is just starting may be
            reached only at the next try.
          </T>
        </p>
      ) : null}
    </div>
  );
}

/** A link this device created: its URL holds the one-time code, so only this tab can show it. */
export interface CreatedGatewayPairingLink {
  readonly pairingLinkId: string;
  readonly url: string;
  readonly expiresAt: string;
}

export function RtcPairDeviceDialog({
  environmentId,
  delegatableScopes,
  open,
  onOpenChange,
  onCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated?: (link: CreatedGatewayPairingLink) => void;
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
  const [created, setCreated] = useState<CreatedGatewayPairingLink | null>(null);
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
      const link = {
        pairingLinkId: result.value.pairingLinkId,
        url: result.value.url,
        expiresAt: DateTime.formatIso(result.value.expiresAt),
      };
      setCreated(link);
      onCreated?.(link);
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not create pairing URL`,
          description: gatewayCommandErrorMessage(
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
                On the device you want to pair, open this link in the F10 Code web app or desktop
                app, or scan or paste it in the Android app. It works once.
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
                <code
                  data-broadcast-private
                  className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground"
                >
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

/** The gateway's warnings and fence level: what the user should know about the host. */
function GatewayHealthRows({
  status,
  gatewayOutdated,
}: {
  readonly status: RtcGatewayStatus;
  readonly gatewayOutdated: boolean | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  // The status line already names the last ntfy failure.
  const warnings = gatewayWarnings(status, gatewayOutdated).filter(
    (warning) => status.lastFailure === undefined || !warning.startsWith("ntfy_"),
  );
  return (
    <>
      {warnings.length > 0 ? (
        <div className="space-y-1.5 px-3 py-2 sm:px-4" role="status">
          {warnings.map((warning) => (
            <p key={warning} className="flex items-start gap-2 text-xs text-warning">
              <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
              <span>{m(gatewayWarningLabel(warning))}</span>
            </p>
          ))}
        </div>
      ) : null}
      <SettingsRow
        title={gt`Server isolation`}
        description={m(GATEWAY_FENCE_LABELS[status.fence])}
        status={
          status.fence === "none" ? (
            <span className="text-warning">
              {gt`Nothing keeps the server from reaching the gateway's keys and device list.`}
            </span>
          ) : null
        }
        control={
          <span className="text-xs text-muted-foreground">
            {gt`Gateway ${{ version: status.gatewayVersion }}`}
          </span>
        }
      />
    </>
  );
}

/**
 * End-to-end encrypted remote access, run by the environment's gateway over `f10-auth`. Any
 * device that can read access sees it; only one holding every permission can change it, and the
 * gateway enforces each rule shown here.
 */
export function RtcRemoteAccessSettings({
  environmentId,
  canEditSettings,
  canTest,
  releaseTrack,
  gatewayOutdated,
  webAppUrlSuggestion,
}: {
  readonly environmentId: EnvironmentId;
  /** Holds every grant scope: the gateway refuses `settings.update` to any other device. */
  readonly canEditSettings: boolean;
  /** `access:write`. */
  readonly canTest: boolean;
  /** The server's word on a gateway that can't tell how old it is. */
  readonly gatewayOutdated: boolean | undefined;
  /** The server's own word, so it only picks which of F10's web apps is the default. */
  readonly releaseTrack: ReleaseTrack | null;
  readonly webAppUrlSuggestion: string | null;
}) {
  const m = useMessages();
  const status = useEnvironmentQuery(
    authEnvironment.rtcStatus({ environmentId, input: {} }),
    m,
  ).data;
  const settingsQuery = useEnvironmentQuery(
    authEnvironment.gatewaySettings({ environmentId, input: null }),
    m,
  );
  // The gateway answers each update with the settings as saved; they win over the query's copy.
  const [saved, setSaved] = useState<RtcGatewaySettings | null>(null);
  const settings = saved ?? settingsQuery.data;
  // Only an RTC route has a gateway to answer; elsewhere neither ever arrives.
  if (status === null || settings === null) return null;
  const onSaved = (next: RtcGatewaySettings) => {
    setSaved(next);
    settingsQuery.refresh();
  };
  const onUnsaved = () => {
    setSaved(null);
    settingsQuery.refresh();
  };
  return (
    <>
      <RtcRemoteAccessForm
        environmentId={environmentId}
        status={status}
        settings={settings}
        canEditSettings={canEditSettings}
        canTest={canTest}
        gatewayOutdated={gatewayOutdated}
        releaseTrack={releaseTrack}
        webAppUrlSuggestion={webAppUrlSuggestion}
        onSaved={onSaved}
        onUnsaved={onUnsaved}
      />
      {/* An older gateway has no webhook delivery to set up. */}
      {status.webhooks === undefined ? null : (
        <GatewayWebhookSettings
          environmentId={environmentId}
          webhooks={status.webhooks}
          settings={settings}
          canEditSettings={canEditSettings}
          onSaved={onSaved}
          onUnsaved={onUnsaved}
        />
      )}
    </>
  );
}

export function RtcRemoteAccessForm({
  environmentId,
  status,
  settings,
  canEditSettings,
  canTest,
  releaseTrack,
  gatewayOutdated,
  webAppUrlSuggestion,
  onSaved,
  onUnsaved,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: RtcGatewayStatus;
  readonly settings: RtcGatewaySettings;
  readonly canEditSettings: boolean;
  readonly canTest: boolean;
  readonly gatewayOutdated: boolean | undefined;
  readonly releaseTrack: ReleaseTrack | null;
  readonly webAppUrlSuggestion: string | null;
  readonly onSaved: (settings: RtcGatewaySettings) => void;
  /** The gateway uses the change without having saved it: what it holds now has to be read. */
  readonly onUnsaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useAtomCommand(authEnvironment.updateGatewaySettings, {
    reportFailure: false,
  });
  const testSignaling = useAtomCommand(authEnvironment.rtcTestSignaling, { reportFailure: false });
  const [generatedPrefix] = useState(generateRtcTopicPrefix);
  const [saving, setSaving] = useState(false);
  const [ntfyUrlInvalid, setNtfyUrlInvalid] = useState(false);
  const [webAppUrlInvalid, setWebAppUrlInvalid] = useState(false);
  // Kept in the field so the user can fix it; never saved.
  const [rejectedStun, setRejectedStun] = useState<{
    readonly value: string;
    readonly problem: "format" | "local";
  } | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [checks, setChecks] = useState<ReadonlyArray<RtcSignalingCheck> | null>(null);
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

  const readOnly = !canEditSettings || saving;
  const topicPrefix = settings.topicPrefix || generatedPrefix;
  const defaultWebAppUrl = (ntfyUrl: string) =>
    defaultRtcWebAppUrl(ntfyUrl, releaseTrack, webAppUrlSuggestion);
  const defaultUrl = defaultWebAppUrl(settings.ntfyUrl);
  const usesDefaultNtfy = settings.ntfyUrl === DEFAULT_RTC_NTFY_URL;
  const webAppUrl = settings.webAppUrl || defaultUrl || "";
  // The gateway tests the saved values whether or not encrypted connections are on.
  // An unsaved generated prefix is saved first, so a fresh environment can test the default.
  const testReady = settings.ntfyUrl !== "" && (settings.topicPrefix !== "" || !readOnly);
  const commands = ntfySetupCommands(topicPrefix);

  /** Every save also keeps the generated prefix and the default web app URL. */
  const save = async (patch: RtcGatewaySettingsPatch): Promise<boolean> => {
    setSaving(true);
    setRefusal(null);
    const nextWebAppUrl = defaultWebAppUrl(patch.ntfyUrl ?? settings.ntfyUrl);
    const result = await updateSettings({
      environmentId,
      input: {
        ...(settings.topicPrefix || settings.topicPrefixLocked
          ? {}
          : { topicPrefix: generatedPrefix }),
        ...(settings.webAppUrl || nextWebAppUrl === null ? {} : { webAppUrl: nextWebAppUrl }),
        ...patch,
      },
    });
    setSaving(false);
    if (result._tag === "Success") {
      onSaved(result.value);
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      if (isUnsavedByGateway(failure)) onUnsaved();
      setRefusal(gatewayCommandErrorMessage(failure, gt`The settings could not be saved.`, m));
    }
    return false;
  };

  const runTest = async () => {
    if (settings.topicPrefix === "" && !(await save({}))) return;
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
          description: gatewayCommandErrorMessage(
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
      description={gt`Reach this environment from paired devices over a direct encrypted connection, signaled through an ntfy server: by default one the F10 team runs, or your own. The environment's gateway decides who may connect; the server itself never sees these settings.`}
    >
      {canEditSettings ? null : (
        <p className="px-3 py-2 text-xs text-muted-foreground sm:px-4">
          <T>
            Read only: only a device that holds every permission can change these settings, because
            they decide where pairing links and the ntfy token go.
          </T>
        </p>
      )}
      {refusal === null ? null : (
        <p role="alert" className="px-3 py-2 text-xs text-destructive sm:px-4">
          {refusal}
        </p>
      )}
      <SettingsRow
        title={gt`Allow encrypted connections`}
        description={<GatewayStatusText status={status} />}
        control={
          <Switch
            checked={settings.remoteEnabled}
            disabled={readOnly}
            aria-label={gt`Allow end-to-end encrypted connections`}
            onCheckedChange={(next) => void save({ remoteEnabled: next })}
          />
        }
      />
      <GatewayHealthRows status={status} gatewayOutdated={gatewayOutdated} />
      <SettingsRow
        title={<label htmlFor="rtc-ntfy-url">{gt`ntfy server`}</label>}
        description={gt`The default is run by the F10 team and needs no token. It relays only sealed messages, and sees the IP addresses of this environment and its devices and when they connect. For your own server, enter its HTTPS URL; a server on another host clears the saved token unless you enter a new one with it.`}
        status={
          ntfyUrlInvalid ? (
            <span className="text-destructive">{gt`Enter an https:// URL.`}</span>
          ) : null
        }
        control={
          <div className={cn("flex min-w-0 items-center gap-2", FIELD_CLASSNAME)}>
            <DraftInput
              id="rtc-ntfy-url"
              size="sm"
              className="min-w-0 flex-1"
              value={settings.ntfyUrl}
              placeholder="https://ntfy.example.com"
              disabled={readOnly}
              spellCheck={false}
              onCommit={(next) => {
                const trimmed = next.trim();
                const valid = trimmed === "" || isAllowedRtcServiceUrl(trimmed);
                setNtfyUrlInvalid(!valid);
                if (valid && trimmed !== settings.ntfyUrl) void save({ ntfyUrl: trimmed });
              }}
            />
            {settings.ntfyUrl !== DEFAULT_RTC_NTFY_URL && !readOnly ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setNtfyUrlInvalid(false);
                  void save({ ntfyUrl: DEFAULT_RTC_NTFY_URL });
                }}
              >
                <T>Use default</T>
              </Button>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        title={<label htmlFor="rtc-ntfy-token">{gt`ntfy token`}</label>}
        description={
          settings.ntfyTokenSet
            ? gt`The access token of this environment's ntfy user. Enter a new one to replace it.`
            : gt`Only for your own ntfy server: the access token of this environment's ntfy user. Leave it empty on a server open to everyone, such as the default.`
        }
        control={
          <div className={cn("flex min-w-0 items-center gap-2", FIELD_CLASSNAME)}>
            <SecretInput
              id="rtc-ntfy-token"
              size="sm"
              className="min-w-0 flex-1"
              configured={settings.ntfyTokenSet}
              configuredPlaceholder={gt({
                context: "a stored secret, shown in its empty field",
              })`Saved`}
              disabled={readOnly}
              value=""
              onCommit={(next) => {
                if (next.trim() !== "") void save({ ntfyToken: next.trim() });
              }}
            />
            {settings.ntfyTokenSet && !readOnly ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-destructive"
                aria-label={gt`Clear the ntfy token`}
                onClick={() => void save({ ntfyToken: "" })}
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
          ) : settings.stunUrl !== "" && !isRtcStunUrl(settings.stunUrl) ? (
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
              value={rejectedStun?.value ?? settings.stunUrl}
              placeholder={gt({ context: "an empty STUN server field" })`None`}
              disabled={readOnly}
              spellCheck={false}
              onCommit={(next) => {
                const trimmed = next.trim();
                const problem = trimmed === "" ? undefined : rtcStunUrlProblem(trimmed);
                setRejectedStun(problem === undefined ? null : { value: next, problem });
                if (problem === undefined && trimmed !== settings.stunUrl) {
                  void save({ stunUrl: trimmed });
                }
              }}
            />
            {(settings.stunUrl !== DEFAULT_RTC_STUN_URL || rejectedStun !== null) && !readOnly ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setRejectedStun(null);
                  void save({ stunUrl: DEFAULT_RTC_STUN_URL });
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
        saved={settings.topicPrefix !== ""}
        tokenSet={settings.ntfyTokenSet}
        locked={settings.topicPrefixLocked}
        disabled={readOnly}
        onCommit={(next) => void save({ topicPrefix: next })}
      />
      <SettingsRow
        title={<label htmlFor="rtc-web-app-url">{gt`Web app URL`}</label>}
        description={
          usesDefaultNtfy
            ? gt`Pairing links open there. The default is run by the F10 team: whoever runs it could act as the browsers paired there. The desktop and Android apps take the same links without it.`
            : settings.webAppUrl === "" && defaultUrl !== null
              ? gt`Suggested from this environment's HTTPS address and saved with your first change here. Pairing links open there.`
              : gt`Your own HTTPS host of the F10 Code web app. Pairing links open there.`
        }
        status={
          webAppUrlInvalid ? (
            <span className="text-destructive">{gt`Enter an https:// URL.`}</span>
          ) : !usesDefaultNtfy && isHostedWebAppUrl(settings.webAppUrl) ? (
            <span className="text-warning">
              {gt`The F10 team's web app only works with the default ntfy server. Enter the address of one you host, or use the default ntfy server.`}
            </span>
          ) : null
        }
        control={
          <div className={cn("flex min-w-0 items-center gap-2", FIELD_CLASSNAME)}>
            <DraftInput
              id="rtc-web-app-url"
              size="sm"
              className="min-w-0 flex-1"
              value={webAppUrl}
              placeholder="https://f10.example.com"
              disabled={readOnly}
              spellCheck={false}
              onCommit={(next) => {
                const trimmed = next.trim();
                const valid = trimmed === "" || isAllowedRtcServiceUrl(trimmed);
                setWebAppUrlInvalid(!valid);
                if (valid && trimmed !== settings.webAppUrl) void save({ webAppUrl: trimmed });
              }}
            />
            {usesDefaultNtfy && defaultUrl !== null && webAppUrl !== defaultUrl && !readOnly ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                onClick={() => {
                  setWebAppUrlInvalid(false);
                  void save({ webAppUrl: defaultUrl });
                }}
              >
                <T>Use default</T>
              </Button>
            ) : null}
          </div>
        }
      />
      {settings.ntfyUrl === DEFAULT_RTC_NTFY_URL ? null : (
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
                must deny access by default, turn attachments off and keep messages for one minute
                (cache-duration: "1m").
              </T>
            </p>
            <p className="text-xs text-muted-foreground">
              <T>
                The tier gives this environment its own, higher request limits, so devices on the
                same network can't use up the budget it answers from.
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
      )}
      <SettingsRow
        title={gt`Test signaling`}
        description={
          testReady
            ? gt`Checks the saved ntfy server and its access rules, also while encrypted connections are off.`
            : gt`Set an ntfy server first.`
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
    </SettingsSection>
  );
}

/** The topic prefix field: generated by default, fixed while remote devices depend on it. */
function RtcTopicPrefixField({
  value,
  saved,
  tokenSet,
  locked,
  disabled,
  onCommit,
}: {
  readonly value: string;
  readonly saved: boolean;
  readonly tokenSet: boolean;
  readonly locked: boolean;
  readonly disabled: boolean;
  readonly onCommit: (next: string) => void;
}) {
  const gt = useGT();
  const [invalid, setInvalid] = useState(false);
  return (
    <SettingsRow
      title={<label htmlFor="rtc-topic-prefix">{gt`Topic prefix`}</label>}
      description={
        locked
          ? gt`Fixed while a remote device is paired, a pairing link is open or a guest has access: their mailboxes use it. Revoke them under Devices and Guests to change it.`
          : saved && tokenSet
            ? gt`The token's ntfy access must cover topics with this prefix.`
            : saved
              ? gt`This environment's mailbox topics start with it.`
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
