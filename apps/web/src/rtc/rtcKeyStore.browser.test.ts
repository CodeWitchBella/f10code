import { RtcClientKeyStore } from "@t3tools/client-runtime/rtc";
import { generateRtcKeys, type WebRtcKeys } from "@t3tools/shared/rtc/protocol";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as RtcKeyStore from "./rtcKeyStore";

describe("IndexedDB RTC key store", () => {
  it.effect("round trips keys whose private halves stay non-extractable", () =>
    Effect.gen(function* () {
      const store = yield* RtcClientKeyStore.RtcClientKeyStore;
      const keys = yield* generateRtcKeys();
      yield* store.put("rtc:round-trip", keys);

      const stored = Option.getOrThrow(yield* store.get("rtc:round-trip")) as WebRtcKeys;
      expect(stored.kid).toBe(keys.kid);
      expect(stored.publicKeys).toEqual(keys.publicKeys);
      expect(stored.sig.privateKey.extractable).toBe(false);
      expect(stored.kem.privateKey.extractable).toBe(false);
      const exported = yield* Effect.promise(() =>
        crypto.subtle.exportKey("jwk", stored.sig.privateKey).then(
          () => "exported",
          () => "refused",
        ),
      );
      expect(exported).toBe("refused");

      yield* store.remove("rtc:round-trip");
      expect(yield* store.get("rtc:round-trip")).toEqual(Option.none());
    }).pipe(Effect.provide(RtcKeyStore.layer)),
  );
});
