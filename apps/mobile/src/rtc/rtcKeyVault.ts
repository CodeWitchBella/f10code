import type { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import type { F10Rtc, F10RtcKeys } from "@t3tools/mobile-f10-rtc-native";

const ALIAS_PREFIX = "f10.rtc.v1.";

/** The vault alias of a catalog route's connection id: one alias holds both key pairs. */
export const rtcKeyAlias = (connectionId: string) => `${ALIAS_PREFIX}${connectionId}`;

// Pairing stores keys before it saves the catalog, so a cleanup that read the catalog earlier
// must leave them alone. A JS reload ends any pairing, so per-runtime memory is enough.
const storedThisRun = new Set<string>();

export async function storeRtcKeys(rtc: F10Rtc, connectionId: string, keys: F10RtcKeys) {
  const alias = rtcKeyAlias(connectionId);
  storedThisRun.add(alias);
  await rtc.storeKeys(alias, keys);
}

/**
 * Deletes vault keys whose connection id has no entry in the loaded catalog (a crash between
 * storing keys and saving the catalog, or a remove that died midway). An empty catalog removes
 * nothing: a catalog that failed to decode is discarded as empty and must not cost every pairing
 * its keys.
 */
export async function removeOrphanRtcKeys(
  rtc: F10Rtc,
  catalog: ConnectionCatalogDocument,
): Promise<ReadonlyArray<string>> {
  if (catalog.profiles.length === 0) return [];
  const keep = new Set(catalog.profiles.map((profile) => rtcKeyAlias(profile.connectionId)));
  const orphans = (await rtc.listKeyAliases()).filter(
    (alias) => alias.startsWith(ALIAS_PREFIX) && !keep.has(alias) && !storedThisRun.has(alias),
  );
  for (const alias of orphans) await rtc.deleteKeys(alias);
  return orphans;
}
