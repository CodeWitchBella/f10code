import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AuthEnvironmentScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useAtom } from "@effect/atom-react";
import { msg, T, useGT, useMessages, plural, part, type Msg } from "gt-react";
import { CheckIcon, CopyIcon, PencilIcon, PlusIcon, QrCodeIcon } from "lucide-react";
import { useId, useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import type { ServerClientSessionRecord, ServerPairingLinkRecord } from "~/environments/primary";
import { useClientSettings } from "~/hooks/useSettings";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useNowSecond } from "~/hooks/useNowSecond";
import { authEnvironment } from "~/state/auth";
import { requestedGatewayPairingAtom } from "~/state/gatewayPairing";
import { useAtomCommand } from "~/state/use-atom-command";
import { formatElapsedDurationLabel, formatExpiresInLabel } from "~/timestampFormat";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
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
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import {
  gatewayCommandErrorMessage,
  isUnsavedByGateway,
  revokeOthersLocksOutDesktop,
} from "./RtcRemoteAccessSettings.logic";
import { type CreatedGatewayPairingLink, RtcPairDeviceDialog } from "./RtcRemoteAccessSettings";
import { SettingsSection } from "./settingsLayout";

const DEVICE_LABEL_MAX = 80;

const DEVICE_TYPE_LABELS: Record<"desktop" | "mobile" | "tablet" | "bot", string | Msg> = {
  desktop: msg({ context: "kind of device a signed-in client runs on" })`Desktop`,
  mobile: msg({ context: "kind of device a signed-in client runs on" })`Mobile`,
  tablet: msg({ context: "kind of device a signed-in client runs on" })`Tablet`,
  bot: msg({ context: "kind of device a signed-in client runs on" })`Bot`,
};

function deviceLabel(clientSession: ServerClientSessionRecord) {
  return clientSession.client.label ?? null;
}

function RenameDeviceDialog({
  environmentId,
  session,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly session: ServerClientSessionRecord;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const renameDevice = useAtomCommand(authEnvironment.renameDevice, { reportFailure: false });
  const [label, setLabel] = useState(deviceLabel(session) ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = label.trim();
  const valid = trimmed.length > 0 && trimmed.length <= DEVICE_LABEL_MAX;

  const submit = async () => {
    if (!valid || saving) return;
    setSaving(true);
    setError(null);
    const result = await renameDevice({
      environmentId,
      input: { sessionId: session.sessionId, label: trimmed },
    });
    setSaving(false);
    if (result._tag === "Success") {
      onClose();
    } else if (!isAtomCommandInterrupted(result)) {
      setError(
        gatewayCommandErrorMessage(
          squashAtomCommandFailure(result),
          gt`The device could not be renamed.`,
          m,
        ),
      );
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-sm">
        <DialogHeader>
          <DialogTitle>
            <T>Rename device</T>
          </DialogTitle>
          <DialogDescription>
            <T>The name every paired device sees in this list.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <Input
            value={label}
            aria-label={gt`Device name`}
            maxLength={DEVICE_LABEL_MAX}
            autoFocus
            disabled={saving}
            onChange={(event) => setLabel(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void submit();
            }}
          />
          {error === null ? null : (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={saving} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button disabled={!valid || saving} onClick={() => void submit()}>
            {saving ? gt`Saving…` : gt`Rename`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function GatewayPairingLinkRow({
  link,
  url,
  canRevoke,
  revoking,
  onRevoke,
}: {
  readonly link: ServerPairingLinkRecord;
  readonly url: string | undefined;
  readonly canRevoke: boolean;
  readonly revoking: boolean;
  readonly onRevoke: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const [shareOpen, setShareOpen] = useState(false);
  const panelId = useId();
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
  // An expired link is gone from the gateway's next snapshot; hide it until then.
  if (new Date(link.expiresAt).getTime() <= nowMs) return null;
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={gt`Link created at ${{ time: formatAccessTimestamp(link.createdAt, timestampFormat) }}`}
              dotClassName="bg-warning"
            />
            <h3 className="text-sm font-medium text-foreground">
              {link.label ?? gt`Pairing link`}
            </h3>
          </div>
          <p className="text-xs text-muted-foreground">
            <SharedTooltipTrigger
              render={<span />}
              label={formatAccessTimestamp(link.expiresAt, timestampFormat)}
            >
              {formatExpiresInLabel(link.expiresAt, nowMs, m)}
            </SharedTooltipTrigger>
            {url === undefined ? (
              <>
                <span aria-hidden> · </span>
                <T>Its link is shown only on the device that created it.</T>
              </>
            ) : null}
          </p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {url === undefined ? null : (
            <Button
              size="xs"
              variant="outline"
              aria-expanded={shareOpen}
              aria-controls={panelId}
              onClick={() => setShareOpen((open) => !open)}
            >
              <QrCodeIcon aria-hidden />
              <T>Share</T>
            </Button>
          )}
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={!canRevoke || revoking}
            onClick={onRevoke}
          >
            {revoking ? gt`Revoking…` : gt`Revoke`}
          </Button>
        </div>
      </div>
      {shareOpen && url !== undefined ? (
        <div
          id={panelId}
          className="mt-3 flex flex-col gap-4 border-t border-border/50 pt-3 sm:flex-row sm:items-start sm:justify-between"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 self-start rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5">
            <code
              data-broadcast-private
              className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground"
            >
              {url}
            </code>
            <Button
              size="xs"
              variant="ghost"
              className="shrink-0"
              onClick={() => copyToClipboard(url, undefined)}
            >
              {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {isCopied ? gt`Copied` : gt`Copy link`}
            </Button>
          </div>
          <div className="w-fit shrink-0 self-center rounded-xl bg-white p-3 sm:self-start">
            <QRCodeSvg
              value={url}
              size={168}
              level="L"
              marginSize={1}
              title={gt`Pairing link. Scan to open on another device`}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function GatewayDeviceRow({
  session,
  canWrite,
  revoking,
  onRevoke,
  onRename,
}: {
  readonly session: ServerClientSessionRecord;
  readonly canWrite: boolean;
  readonly revoking: boolean;
  readonly onRevoke: () => void;
  readonly onRename: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const live = session.current || session.connected;
  const lastConnectedAt = session.lastConnectedAt;
  const statusTooltip = live
    ? lastConnectedAt
      ? gt`Connected for ${{ duration: formatElapsedDurationLabel(lastConnectedAt, nowMs, m) }}`
      : gt`Connected`
    : lastConnectedAt
      ? gt`Last connected at ${{ time: formatAccessTimestamp(lastConnectedAt, timestampFormat) }}`
      : gt`Not connected yet.`;
  const { deviceType } = session.client;
  const typeLabel = deviceType === "unknown" ? null : m(DEVICE_TYPE_LABELS[deviceType]);
  const name = deviceLabel(session) ?? typeLabel ?? gt`Unnamed device`;
  const details = [
    deviceLabel(session) === null ? null : typeLabel,
    live
      ? gt`Connected`
      : lastConnectedAt
        ? gt`Last connected ${{ time: formatAccessTimestamp(lastConnectedAt, timestampFormat) }}`
        : gt`Not connected yet`,
  ].filter((value): value is string => value !== null);
  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={statusTooltip}
              dotClassName={live ? "bg-success" : "bg-muted-foreground/30"}
            />
            <h3 className="min-w-0 truncate text-sm font-medium text-foreground">{name}</h3>
            {session.current ? (
              <span className="shrink-0 rounded-md border border-border/50 bg-muted/50 px-1 py-0.5 text-3xs text-muted-foreground/80">
                <T>This device</T>
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{details.join(" · ")}</p>
        </div>
        <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
          {canWrite || session.current ? (
            <Button
              size="xs"
              variant="outline"
              aria-label={gt`Rename ${{ device: name }}`}
              onClick={onRename}
            >
              <PencilIcon aria-hidden />
              <T>Rename</T>
            </Button>
          ) : null}
          {session.current ? null : (
            <Button
              size="xs"
              variant="destructive-outline"
              disabled={!canWrite || revoking}
              onClick={onRevoke}
            >
              {revoking ? gt`Revoking…` : gt`Revoke`}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * The devices and open pairing links of an environment reached through its gateway. The gateway
 * decides who may do what; buttons only hide what it would refuse.
 */
export function GatewayDevicesSettings({
  environmentId,
  pairingLinks,
  clientSessions,
  isLoading,
  error,
  canWrite,
  delegatableScopes,
  guests,
}: {
  readonly environmentId: EnvironmentId;
  readonly pairingLinks: ReadonlyArray<ServerPairingLinkRecord>;
  readonly clientSessions: ReadonlyArray<ServerClientSessionRecord>;
  readonly isLoading: boolean;
  readonly error: string | null;
  readonly canWrite: boolean;
  readonly delegatableScopes: ReadonlyArray<AuthEnvironmentScope>;
  /** How many guests and guest links there are: Revoke others ends them too. */
  readonly guests: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const revokePairingLink = useAtomCommand(authEnvironment.revokePairingLink, {
    reportFailure: false,
  });
  const revokeClient = useAtomCommand(authEnvironment.revokeClient, { reportFailure: false });
  const revokeOtherClients = useAtomCommand(authEnvironment.revokeOtherClients, {
    reportFailure: false,
  });
  const [requestedPairing, setRequestedPairing] = useAtom(requestedGatewayPairingAtom);
  const [pairOpenHere, setPairOpenHere] = useState(false);
  // The palette's request holds the dialog open until it closes.
  const pairOpen = pairOpenHere || (canWrite && requestedPairing === environmentId);
  const setPairOpen = (open: boolean) => {
    setPairOpenHere(open);
    if (!open) setRequestedPairing(null);
  };
  const [createdUrls, setCreatedUrls] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [revokingOthers, setRevokingOthers] = useState(false);
  const [renaming, setRenaming] = useState<ServerClientSessionRecord | null>(null);

  const failed = (title: string, failure: unknown, fallback: string) =>
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: isUnsavedByGateway(failure) ? gt`In effect, but not saved` : title,
        description: gatewayCommandErrorMessage(failure, fallback, m),
      }),
    );

  const handleRevokeLink = async (link: ServerPairingLinkRecord) => {
    setRevokingId(link.id);
    const result = await revokePairingLink({ environmentId, input: { id: link.id } });
    setRevokingId(null);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Pairing link revoked` });
    } else if (!isAtomCommandInterrupted(result)) {
      failed(
        gt`Could not revoke pairing link`,
        squashAtomCommandFailure(result),
        gt`Failed to revoke pairing link.`,
      );
    }
  };

  const handleRevokeDevice = async (session: ServerClientSessionRecord) => {
    setRevokingId(session.sessionId);
    const result = await revokeClient({ environmentId, input: { sessionId: session.sessionId } });
    setRevokingId(null);
    if (result._tag === "Success") {
      const device = deviceLabel(session) ?? gt`Unnamed device`;
      toastManager.add({
        type: "success",
        title: gt`${{ device }} revoked`,
        description: gt`It needs a new pairing link to connect again.`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      failed(
        gt`Could not revoke the device`,
        squashAtomCommandFailure(result),
        gt`Failed to revoke client access.`,
      );
    }
  };

  const handleRevokeOthers = async () => {
    const message = revokeOthersLocksOutDesktop(clientSessions)
      ? gt`Revoke every other device? Each needs a new pairing link to connect again. Guests lose access too, and guest links stop working.

This includes the F10 Code desktop app on the host. It pairs itself again only while every paired device is a desktop, so it stays out while this device is paired. To let it back in, revoke this device too, or run f10-gateway revoke on the host, then reopen F10 Code.`
      : gt`Revoke every other device? Each needs a new pairing link to connect again. Guests lose access too, and guest links stop working.`;
    if ((await requestConfirmDialog(message, { variant: "destructive" })) !== true) return;
    setRevokingOthers(true);
    const result = await revokeOtherClients({ environmentId, input: {} });
    setRevokingOthers(false);
    if (result._tag === "Success") {
      const { revokedCount } = result.value;
      toastManager.add({
        type: "success",
        title:
          // The gateway counts guests' browsers too.
          guests > 0
            ? gt`Revoked all other devices and guests`
            : gt`${plural(
                { count: revokedCount },
                {
                  "=1": "Revoked 1 other device",
                  other: part`Revoked ${{ count: revokedCount }} other devices`,
                },
              )}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      failed(
        gt`Could not revoke other devices`,
        squashAtomCommandFailure(result),
        gt`Failed to revoke other clients.`,
      );
    }
  };

  const hasOthers = guests > 0 || clientSessions.some((session) => !session.current);
  return (
    <SettingsSection
      id="authorized-clients"
      title={gt`Devices`}
      description={gt`Devices paired with this environment over end-to-end encrypted connections, and the pairing links still open.`}
      headerAction={
        canWrite ? (
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              size="xs-multiline"
              variant="destructive-outline"
              disabled={revokingOthers || !hasOthers}
              onClick={() => void handleRevokeOthers()}
            >
              {revokingOthers ? gt`Revoking…` : gt`Revoke others`}
            </Button>
            <Button size="xs-multiline" onClick={() => setPairOpen(true)}>
              <PlusIcon className="size-3" />
              <T>Pair a device…</T>
            </Button>
          </div>
        ) : undefined
      }
    >
      {error === null ? null : (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-destructive">{error}</p>
        </div>
      )}
      {pairingLinks.map((link) => (
        <GatewayPairingLinkRow
          key={link.id}
          link={link}
          url={createdUrls.get(link.id)}
          canRevoke={canWrite}
          revoking={revokingId === link.id}
          onRevoke={() => void handleRevokeLink(link)}
        />
      ))}
      {clientSessions.map((session) => (
        <GatewayDeviceRow
          key={session.sessionId}
          session={session}
          canWrite={canWrite}
          revoking={revokingId === session.sessionId}
          onRevoke={() => void handleRevokeDevice(session)}
          onRename={() => setRenaming(session)}
        />
      ))}
      {pairingLinks.length === 0 && clientSessions.length === 0 && !isLoading ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-muted-foreground/60">
            <T>No paired devices or open pairing links.</T>
          </p>
        </div>
      ) : null}
      {renaming === null ? null : (
        <RenameDeviceDialog
          environmentId={environmentId}
          session={renaming}
          onClose={() => setRenaming(null)}
        />
      )}
      <RtcPairDeviceDialog
        environmentId={environmentId}
        delegatableScopes={delegatableScopes}
        open={pairOpen}
        onOpenChange={setPairOpen}
        onCreated={(link: CreatedGatewayPairingLink) =>
          setCreatedUrls((current) => new Map(current).set(link.pairingLinkId, link.url))
        }
      />
    </SettingsSection>
  );
}
