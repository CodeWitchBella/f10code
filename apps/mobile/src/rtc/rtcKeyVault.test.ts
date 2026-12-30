import { BearerConnectionProfile } from "@t3tools/client-runtime/connection";
import { EMPTY_CONNECTION_CATALOG_DOCUMENT } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { F10Rtc, F10RtcKeys } from "@t3tools/mobile-f10-rtc-native";
import { describe, expect, it } from "vite-plus/test";

import { removeOrphanRtcKeys, rtcKeyAlias, storeRtcKeys } from "./rtcKeyVault";

function fakeVault(aliases: ReadonlyArray<string>) {
  const stored = new Set(aliases);
  const rtc = {
    listKeyAliases: async () => [...stored],
    deleteKeys: async (alias: string) => void stored.delete(alias),
    storeKeys: async (alias: string) => void stored.add(alias),
  } as Pick<F10Rtc, "listKeyAliases" | "deleteKeys" | "storeKeys"> as F10Rtc;
  return { rtc, stored };
}

const catalogWith = (connectionId: string) => ({
  ...EMPTY_CONNECTION_CATALOG_DOCUMENT,
  profiles: [
    new BearerConnectionProfile({
      connectionId,
      environmentId: EnvironmentId.make("env"),
      label: "env",
      httpBaseUrl: "https://env.example.test",
      wsBaseUrl: "wss://env.example.test",
    }),
  ],
});

describe("removeOrphanRtcKeys", () => {
  it("keeps cataloged keys, other prefixes and keys stored in this run", async () => {
    const { rtc, stored } = fakeVault([
      rtcKeyAlias("kept"),
      rtcKeyAlias("orphan"),
      "f10.rtc.v2.future",
    ]);
    // Pairing stores keys before it saves the catalog the cleanup already read.
    await storeRtcKeys(rtc, "pairing", {} as F10RtcKeys);

    expect(await removeOrphanRtcKeys(rtc, catalogWith("kept"))).toEqual([rtcKeyAlias("orphan")]);
    expect([...stored].sort()).toEqual(
      [rtcKeyAlias("kept"), rtcKeyAlias("pairing"), "f10.rtc.v2.future"].sort(),
    );
  });

  it("removes nothing against an empty catalog", async () => {
    const { rtc, stored } = fakeVault([rtcKeyAlias("a"), rtcKeyAlias("b")]);
    expect(await removeOrphanRtcKeys(rtc, EMPTY_CONNECTION_CATALOG_DOCUMENT)).toEqual([]);
    expect(stored.size).toBe(2);
  });
});
