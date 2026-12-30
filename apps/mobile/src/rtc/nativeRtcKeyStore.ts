import { RtcClientKeyStore } from "@t3tools/client-runtime/rtc";
import type { F10Rtc } from "@t3tools/mobile-f10-rtc-native";
import { keyId, type RtcKeys } from "@t3tools/shared/rtc/protocol";
import { RtcCrypto, type RtcCryptoService } from "@t3tools/shared/rtc/rtcCrypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { nativeKeysOf, nativePublicKeys, nativeRtcKey } from "./nativeRtcCrypto";
import { rtcKeyAlias, storeRtcKeys } from "./rtcKeyVault";

type Operation = RtcClientKeyStore.RtcKeyStoreError["operation"];

// KeyVaultApple.mm: the Keychain can't be read until this device is unlocked once after boot.
// KeyVaultAndroid.cpp: a Keystore failure that kept the wrap key and every key file.
const retryableVault = (cause: unknown) => {
  if (!(cause instanceof Error)) return undefined;
  if (cause.message.includes("the keychain is locked")) return "locked";
  if (cause.message.includes("the key vault is unavailable")) return "unavailable";
  return undefined;
};

const vault = <A>(operation: Operation, run: () => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      const retryable = retryableVault(cause);
      return new RtcClientKeyStore.RtcKeyStoreError({
        operation,
        cause,
        ...(retryable === undefined ? {} : { retryable }),
      });
    },
  });

/** This device's key vault (Keychain / Keystore-wrapped files), one alias per connection. */
export const makeNativeRtcKeyStore = (rtc: F10Rtc, crypto: RtcCryptoService) =>
  RtcClientKeyStore.RtcClientKeyStore.of({
    get: Effect.fn("mobile.RtcClientKeyStore.get")(function* (connectionId: string) {
      const keys = yield* vault("get", () => rtc.loadKeys(rtcKeyAlias(connectionId)));
      if (keys === undefined) return Option.none<RtcKeys>();
      const publicKeys = nativePublicKeys(keys);
      const key = nativeRtcKey(keys);
      const kid = yield* keyId(publicKeys.sig).pipe(Effect.provideService(RtcCrypto, crypto));
      return Option.some<RtcKeys>({ sig: key, kem: key, publicKeys, kid });
    }),
    put: Effect.fn("mobile.RtcClientKeyStore.put")((connectionId: string, keys: RtcKeys) =>
      vault("put", () => storeRtcKeys(rtc, connectionId, nativeKeysOf(keys.sig))),
    ),
    remove: Effect.fn("mobile.RtcClientKeyStore.remove")((connectionId: string) =>
      vault("remove", () => rtc.deleteKeys(rtcKeyAlias(connectionId))),
    ),
  });
