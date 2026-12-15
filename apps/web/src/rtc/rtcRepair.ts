import { type ConnectionCatalogEntry, connectionRoutes } from "@t3tools/client-runtime/connection";

/**
 * The name of a saved environment that already has an encrypted route: pairing it again from a
 * new link replaces that route's pins and keys, so the user confirms first. Null otherwise.
 */
export function savedEncryptedPairingLabel(saved: ConnectionCatalogEntry | undefined) {
  if (saved === undefined) return null;
  return connectionRoutes(saved).some((route) => route.target._tag === "RtcConnectionTarget")
    ? saved.target.label
    : null;
}
