import type { RtcKeys } from "@t3tools/shared/rtc/protocol";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export class RtcKeyStoreError extends Schema.TaggedError<RtcKeyStoreError>()("RtcKeyStoreError", {
  operation: Schema.Literals(["get", "put", "remove"]),
  cause: Schema.Defect(),
  /**
   * The store can't be read yet and the keys are not lost: `locked` before iOS's first unlock since
   * boot, `unavailable` while the Android Keystore fails transiently.
   */
  retryable: Schema.optionalKey(Schema.Literals(["locked", "unavailable"])),
}) {
  override get message() {
    return `RTC key store ${this.operation} failed`;
  }
}

/**
 * This device's RTC keys per connection. Private keys must stay non-extractable, so a platform
 * stores the `CryptoKey`s themselves (IndexedDB structured clone), never exported key material.
 */
export class RtcClientKeyStore extends Context.Service<
  RtcClientKeyStore,
  {
    readonly get: (connectionId: string) => Effect.Effect<Option.Option<RtcKeys>, RtcKeyStoreError>;
    readonly put: (connectionId: string, keys: RtcKeys) => Effect.Effect<void, RtcKeyStoreError>;
    readonly remove: (connectionId: string) => Effect.Effect<void, RtcKeyStoreError>;
  }
>()("@t3tools/client-runtime/rtc/keyStore/RtcClientKeyStore") {}

/** Any connection's id has a colon, so this one is never a connection's. */
const WRITE_CHECK_ID = "write-check";

/**
 * Stores and removes `keys`, as pairing will: it spends its link before it has keys to store, so a
 * device that can't store them must find out first.
 */
export const checkWritable = Effect.fn("RtcClientKeyStore.checkWritable")(function* (
  store: RtcClientKeyStore["Service"],
  keys: RtcKeys,
) {
  yield* store.put(WRITE_CHECK_ID, keys);
  yield* store.remove(WRITE_CHECK_ID);
}, Effect.uninterruptible);

const make = (service: RtcClientKeyStore["Service"]) => RtcClientKeyStore.of(service);

/** A store that lives only as long as its layer, for tests and other throwaway runtimes. */
export const layerMemory = (initial: Iterable<readonly [string, RtcKeys]> = []) =>
  Layer.sync(RtcClientKeyStore, () => {
    const stored = new Map(initial);
    return make({
      get: (connectionId) => Effect.sync(() => Option.fromNullishOr(stored.get(connectionId))),
      put: (connectionId, keys) => Effect.sync(() => void stored.set(connectionId, keys)),
      remove: (connectionId) => Effect.sync(() => void stored.delete(connectionId)),
    });
  });
