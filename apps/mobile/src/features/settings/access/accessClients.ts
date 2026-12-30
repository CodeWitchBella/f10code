import { useAtomValue } from "@effect/atom-react";
import {
  type AccessClientRow,
  type AccessEnvironment,
  type AccessPlace,
  buildAccessClientRows,
  createAccessEnvironmentsAtom,
  type DeviceRevocation,
  hasOpenAccessLinks,
  deviceRevocationFailure,
  otherClientsRevocationCopy,
  otherClientsRevocationFailure,
  revokeDevice,
  revokeOnEnvironments,
} from "@t3tools/client-runtime/access-matrix";
import { isGatewayTarget } from "@t3tools/client-runtime/connection";
import { toServerClock } from "@t3tools/client-runtime/clock";
import { forgetEndedPairingLinks } from "@t3tools/client-runtime/created-pairing-links";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { getMessages, msg, useMessages } from "gt-react-native";
import { useEffect } from "react";

import type { AppSymbolName } from "../../../components/ui/AppSymbol";
import * as Dialog from "../../../components/ui/Dialog";
import { useNowMinuteMs } from "../../../lib/clock";
import { appAtomRegistry } from "../../../state/atom-registry";
import { authEnvironment } from "../../../state/auth";
import { pushSettingsPage } from "../settings-navigation";
import { environmentPresentations } from "../../../state/presentation";
import { environmentSession, readEnvironmentScope } from "../../../state/session";
import { useVisibleSecondClock } from "../../threads/use-visible-second-clock";
import { useSettingsEnvironmentFilter } from "../settings-environment-filter";

export const CLIENT_ICONS: Record<AccessClientRow["deviceType"], AppSymbolName> = {
  desktop: "desktopcomputer",
  mobile: "iphone",
  tablet: "iphone",
  bot: "terminal",
  unknown: "globe",
};

export const accessEnvironmentsAtom = createAccessEnvironmentsAtom({
  presentationsAtom: environmentPresentations.presentationsAtom,
  sessionStateAtom: environmentSession.sessionStateAtom,
  accessChanges: authEnvironment.accessChanges,
});

/** The clients of the environments the Settings filter shows, or of `everywhere`, as one list. */
export function useAccessClients(everywhere = false) {
  const messages = useMessages();
  const { selectedIds } = useSettingsEnvironmentFilter();
  const all = useAtomValue(accessEnvironmentsAtom);
  const environments =
    everywhere || selectedIds === null
      ? all
      : all.filter(({ environmentId }) => selectedIds.has(environmentId));
  const deviceKey = useAtomValue(authEnvironment.deviceKeyAtom);
  const minuteMs = useNowMinuteMs();
  const linksOpen = hasOpenAccessLinks(environments);
  const secondMs = useVisibleSecondClock(linksOpen);
  const nowMs = linksOpen ? secondMs : minuteMs;
  useForgetEndedPairingLinks(nowMs);
  return {
    environments,
    deviceKey,
    nowMs,
    rows: buildAccessClientRows(environments, deviceKey, nowMs, messages),
  };
}

/** Drops the codes of links made here that were used, revoked or have expired. */
export function useForgetEndedPairingLinks(nowMs: number) {
  const environments = useAtomValue(accessEnvironmentsAtom);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the server ends a link, and its code must then leave memory
  useEffect(() => {
    forgetEndedPairingLinks(appAtomRegistry, (environmentId) => {
      const readable = environments.some(
        (environment) =>
          environment.environmentId === environmentId && environment.read === "ready",
      );
      const event = readable
        ? AsyncResult.getOrElse(
            appAtomRegistry.get(authEnvironment.accessChanges({ environmentId, input: null })),
            () => null,
          )
        : null;
      return {
        snapshot: event?.type === "snapshot" ? event.payload : null,
        serverNowMs: toServerClock(environmentId, nowMs),
      };
    });
  }, [environments, nowMs]);
}

/** Whether an environment is reached through its gateway, whose Devices page manages who else is. */
export const isGatewayEnvironment = (environmentId: EnvironmentId) => {
  const target = appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)
    ?.entry.target;
  return target !== undefined && isGatewayTarget(target);
};

/** A gateway makes encrypted links, on its own page; the form here only makes direct ones. */
export const openNewPairingLink = (
  navigation: Parameters<typeof pushSettingsPage>[0],
  environmentId: EnvironmentId,
) =>
  isGatewayEnvironment(environmentId)
    ? pushSettingsPage(navigation, "SettingsEnvironmentDevices", { environmentId })
    : pushSettingsPage(navigation, "SettingsPairingLink", { environmentId });

export const refreshAccess = (environmentId: EnvironmentId) =>
  appAtomRegistry.refresh(authEnvironment.accessChanges({ environmentId, input: null }));

const revokeChecks = {
  isConnected: (environmentId: EnvironmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.connection
      .phase === "connected",
  canWrite: (environmentId: EnvironmentId) =>
    readEnvironmentScope(environmentId, AuthAccessWriteScope),
};

/** Revokes a device on `environments`, then offers to try again only where that failed. */
export async function runDeviceRevoke(
  revocation: DeviceRevocation,
  environments: ReadonlyArray<AccessEnvironment>,
  places: ReadonlyArray<AccessPlace>,
  done: () => void,
): Promise<void> {
  const outcome = await revokeDevice(revocation, environments, {
    ...revokeChecks,
    // One session is enough: its server ends every other the device's key holds.
    revoke: (environmentId) =>
      runAtomCommand(
        appAtomRegistry,
        authEnvironment.revokeClient,
        {
          environmentId,
          input: {
            sessionId: places.find(
              ({ environment }) => environment.environmentId === environmentId,
            )!.sessions[0]!.sessionId,
          },
        },
        { reportFailure: false },
      ),
  });
  const m = await getMessages();
  const failure = deviceRevocationFailure(outcome, revocation.name, m);
  if (failure === null) {
    done();
    return;
  }
  Dialog.alert(failure.title, failure.message, [
    { text: m(msg("Close")), style: "cancel" },
    {
      text: m(msg("Try again")),
      onPress: () =>
        void runDeviceRevoke(
          revocation,
          outcome.failed.map(({ environment }) => environment),
          places,
          done,
        ),
    },
  ]);
}

/** Asks, then signs every other client out of `environments`; what fails can be tried again. */
export async function confirmRevokeOthers(
  environments: ReadonlyArray<AccessEnvironment>,
  onBusy: (busy: boolean) => void,
): Promise<void> {
  const m = await getMessages();
  const run = async (targets: ReadonlyArray<AccessEnvironment>): Promise<void> => {
    onBusy(true);
    const outcome = await revokeOnEnvironments(targets, {
      ...revokeChecks,
      revoke: (environmentId) =>
        runAtomCommand(
          appAtomRegistry,
          authEnvironment.revokeOtherClients,
          { environmentId, input: {} },
          { reportFailure: false },
        ),
    });
    onBusy(false);
    const failure = otherClientsRevocationFailure(outcome, m);
    if (failure === null) return;
    Dialog.alert(failure.title, failure.message, [
      { text: m(msg("Close")), style: "cancel" },
      {
        text: m(msg("Try again")),
        onPress: () => void run(outcome.failed.map(({ environment }) => environment)),
      },
    ]);
  };
  await Dialog.confirm({
    ...otherClientsRevocationCopy(environments, m),
    confirmText: m(msg("Sign out")),
    destructive: true,
    onConfirm: () => void run(environments),
  });
}
