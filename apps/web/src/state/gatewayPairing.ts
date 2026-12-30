import { type EnvironmentPresentation, isGatewayTarget } from "@t3tools/client-runtime/connection";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { readEnvironmentScope } from "./session";

/** A request to open "Pair a device" on Sharing & access for one environment. Spent when the dialog closes. */
export const requestedGatewayPairingAtom = Atom.make<EnvironmentId | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:requested-gateway-pairing"),
);

export function requestGatewayPairing(target: EnvironmentId): void {
  appAtomRegistry.set(requestedGatewayPairingAtom, target);
}

/** Connected gateway environments where this client may create pairing links. */
export function readPairableGatewayEnvironments(): ReadonlyArray<EnvironmentId> {
  return pairableGatewayEnvironments(
    appAtomRegistry.get(environmentPresentations.presentationsAtom),
    (environmentId) => readEnvironmentScope(environmentId, AuthAccessWriteScope),
  );
}

export function pairableGatewayEnvironments(
  presentations: ReadonlyMap<EnvironmentId, Pick<EnvironmentPresentation, "entry" | "connection">>,
  canWriteAccess: (environmentId: EnvironmentId) => boolean,
): ReadonlyArray<EnvironmentId> {
  return [...presentations]
    .filter(
      ([environmentId, presentation]) =>
        isGatewayTarget(presentation.entry.target) &&
        presentation.connection.phase === "connected" &&
        canWriteAccess(environmentId),
    )
    .map(([environmentId]) => environmentId);
}

/** The shortcut pairs only on an unambiguous target: a request nothing takes would open later, unasked. */
export function gatewayPairingTarget(pairable: ReadonlyArray<EnvironmentId>): EnvironmentId | null {
  const [only] = pairable;
  return pairable.length === 1 && only !== undefined ? only : null;
}
