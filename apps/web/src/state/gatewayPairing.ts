import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";

/**
 * A request to open "Pair a device" on Sharing & access: for one environment, or `"shown"` for
 * whichever the page shows. Spent when the dialog closes.
 */
export const requestedGatewayPairingAtom = Atom.make<EnvironmentId | "shown" | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("settings:requested-gateway-pairing"),
);

export function requestGatewayPairing(target: EnvironmentId | "shown"): void {
  appAtomRegistry.set(requestedGatewayPairingAtom, target);
}
