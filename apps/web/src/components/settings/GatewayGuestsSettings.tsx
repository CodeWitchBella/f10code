import { useAtomValue } from "@effect/atom-react";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { GUEST_SHARE_ACTION_LABELS } from "@t3tools/client-runtime/state/guest-share";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AuthGuest } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { Link } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useNowSecond } from "~/hooks/useNowSecond";
import { authEnvironment } from "~/state/auth";
import { useHiddenThreadKeys } from "~/state/entities";
import { environmentPresentations } from "~/state/presentation";
import { environmentThreadShells } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatExpiresInLabel } from "@t3tools/client-runtime/relative-time";
import { confirmGuestShareAction } from "../chat/guestShareActions";
import { guestSharingPausedAtom } from "../chat/guestShareAvailability";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { formatAccessTimestamp } from "./ConnectionsSettings.logic";
import { ITEM_ROW_CLASSNAME, ITEM_ROW_INNER_CLASSNAME } from "./itemRows";
import { gatewayCommandErrorMessage, isUnsavedByGateway } from "./RtcRemoteAccessSettings.logic";
import { SettingsSection } from "./settingsLayout";

function GuestRow({
  environmentId,
  guest,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly guest: AuthGuest;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const nowMs = useNowSecond();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const thread = useAtomValue(
    environmentThreadShells.threadShellsAtom,
    (threads) =>
      threads.find(
        (candidate) =>
          candidate.environmentId === environmentId && candidate.guestShare?.id === guest.shareId,
      ) ?? null,
  );
  const threadRef = thread === null ? null : scopeThreadRef(environmentId, thread.id);
  const threadHidden = useHiddenThreadKeys().has(threadRef === null ? "" : threadKey(threadRef));
  const revokeGuest = useAtomCommand(authEnvironment.revokeGuest, { reportFailure: false });
  const revokeGuestLink = useAtomCommand(authEnvironment.revokeGuestLink, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const expiresAt = DateTime.formatIso(guest.expiresAt);
  const joined = guest.browsers.length;
  const connected = guest.browsers.filter((browser) => browser.connected).length;
  const name = thread?.guestShare?.guestName ?? (joined > 0 ? gt`Guest` : gt`Guest link`);
  const linkState = guest.linkOpen ? gt`Link open` : gt`Link closed`;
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

  const run = async (
    title: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    setBusy(true);
    const result = await command();
    setBusy(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const failure = squashAtomCommandFailure(result);
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: isUnsavedByGateway(failure) ? gt`In effect, but not saved` : title,
        description: gatewayCommandErrorMessage(failure, gt`The gateway did not answer.`, m),
      }),
    );
  };
  const revokeLink = () =>
    run(gt`Could not revoke the guest link`, () =>
      revokeGuestLink({ environmentId, input: { shareId: guest.shareId } }),
    );
  const remove = async () => {
    const agreed = await confirmGuestShareAction("remove-guest", {
      guestName: thread?.guestShare?.guestName ?? null,
      waitingMessages: thread?.pendingGuestMessageCount ?? 0,
    });
    if (!agreed) return;
    await run(gt`Could not remove the guest`, () =>
      revokeGuest({
        environmentId,
        input: { shareId: guest.shareId, threadId: thread?.id ?? null },
      }),
    );
  };

  return (
    <div className={ITEM_ROW_CLASSNAME}>
      <div className={ITEM_ROW_INNER_CLASSNAME}>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex min-h-5 items-center gap-1.5">
            <ConnectionStatusDot
              tooltipText={connected > 0 ? gt`Connected` : browsers}
              dotClassName={
                connected > 0 ? "bg-success" : joined > 0 ? "bg-muted-foreground/30" : "bg-warning"
              }
            />
            <h3 className="min-w-0 truncate text-sm font-medium text-foreground">{name}</h3>
          </div>
          <p className="text-xs text-muted-foreground">
            {[linkState, browsers].join(" · ")}
            <span aria-hidden> · </span>
            <SharedTooltipTrigger
              render={<span />}
              label={formatAccessTimestamp(expiresAt, timestampFormat)}
            >
              {formatExpiresInLabel(expiresAt, toServerClock(environmentId, nowMs), m)}
            </SharedTooltipTrigger>
          </p>
          {threadRef === null || thread === null || threadHidden ? null : (
            <p className="truncate text-xs text-muted-foreground">
              <T>
                Thread:{" "}
                <Var>
                  <Link
                    to="/$environmentId/$threadId"
                    params={buildThreadRouteParams(threadRef)}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    {thread.title}
                  </Link>
                </Var>
              </T>
            </p>
          )}
        </div>
        {canWrite ? (
          <div className="flex w-full shrink-0 items-center gap-2 sm:w-auto sm:justify-end">
            {guest.linkOpen ? (
              <Button
                size="xs"
                // With nobody in, closing the link is all there is to end.
                variant={joined > 0 ? "outline" : "destructive-outline"}
                disabled={busy}
                onClick={() => void revokeLink()}
              >
                <T>Revoke link</T>
              </Button>
            ) : null}
            {joined > 0 ? (
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={busy}
                onClick={() => void remove()}
              >
                {m(GUEST_SHARE_ACTION_LABELS["remove-guest"])}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The guests the environment's gateway lets in, apart from the devices that are paired with it.
 * The gateway ends them here, so a change it could not save is said.
 */
export function GatewayGuestsSettings({
  environmentId,
  guests,
  canWrite,
}: {
  readonly environmentId: EnvironmentId;
  readonly guests: ReadonlyArray<AuthGuest>;
  readonly canWrite: boolean;
}) {
  const gt = useGT();
  const sharingEnabled = useAtomValue(
    environmentPresentations.serverConfigsAtom,
    (configs) => configs.get(environmentId)?.settings.guestSharingEnabled === true,
  );
  const paused = useAtomValue(guestSharingPausedAtom(environmentId));
  if (guests.length === 0 && !sharingEnabled) return null;

  return (
    <SettingsSection
      id="guests"
      title={gt`Guests`}
      description={gt`People who joined one thread with a guest link, and the links still open. Access ends 24 hours after a link was made.`}
    >
      {paused ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-warning-foreground">
            <T>
              Paused: guests see nothing while{" "}
              <Link
                to="/settings/labs"
                hash="guest-links"
                search={{ machine: environmentId }}
                className="underline underline-offset-2"
              >
                Guest links
              </Link>{" "}
              are off in Labs.
            </T>
          </p>
        </div>
      ) : null}
      {guests.map((guest) => (
        <GuestRow
          key={guest.shareId}
          environmentId={environmentId}
          guest={guest}
          canWrite={canWrite}
        />
      ))}
      {guests.length === 0 ? (
        <div className={ITEM_ROW_CLASSNAME}>
          <p className="text-xs text-muted-foreground/60">
            <T>No guests or open guest links. Share a thread from its menu.</T>
          </p>
        </div>
      ) : null}
    </SettingsSection>
  );
}
