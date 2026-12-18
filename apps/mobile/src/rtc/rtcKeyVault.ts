import type { F10Rtc } from "@t3tools/mobile-f10-rtc-native";

const ALIAS_PREFIX = "f10.rtc.v1.";

/** The vault alias of a catalog route's connection id: one alias holds both key pairs. */
export const rtcKeyAlias = (connectionId: string) => `${ALIAS_PREFIX}${connectionId}`;

/**
 * Deletes vault keys whose connection id has no catalog entry (a crash between storing keys and
 * saving the catalog, or a remove that died midway). Call once the catalog has loaded.
 */
export async function removeOrphanRtcKeys(
  rtc: F10Rtc,
  connectionIds: Iterable<string>,
): Promise<ReadonlyArray<string>> {
  const keep = new Set(Array.from(connectionIds, rtcKeyAlias));
  const orphans = (await rtc.listKeyAliases()).filter(
    (alias) => alias.startsWith(ALIAS_PREFIX) && !keep.has(alias),
  );
  for (const alias of orphans) await rtc.deleteKeys(alias);
  return orphans;
}
