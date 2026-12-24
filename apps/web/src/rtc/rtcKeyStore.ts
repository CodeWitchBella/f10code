import { RtcClientKeyStore } from "@t3tools/client-runtime/rtc";
import type { RtcKeys, WebRtcKeys } from "@t3tools/shared/rtc/protocol";
import { webKeyPair } from "@t3tools/shared/rtc/rtcCrypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { unregisterWorker } from "./serviceWorkerBridge";

// Values are `WebRtcKeys` as structured clones: the private `CryptoKey`s stay non-extractable.
const DATABASE_NAME = "f10:rtc-keys";
const DATABASE_VERSION = 1;
const STORE_NAME = "keys";

type Operation = RtcClientKeyStore.RtcKeyStoreError["operation"];

const keyStoreError = (operation: Operation, cause: unknown) =>
  new RtcClientKeyStore.RtcKeyStoreError({ operation, cause });

const openDatabase = (operation: Operation) =>
  Effect.callback<IDBDatabase, RtcClientKeyStore.RtcKeyStoreError>((resume) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("error", () =>
      resume(Effect.fail(keyStoreError(operation, request.error))),
    );
    request.addEventListener("upgradeneeded", () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    });
    request.addEventListener("success", () => resume(Effect.succeed(request.result)));
  });

const withStore = <A>(
  operation: Operation,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest,
  read: (result: unknown) => A,
) =>
  Effect.acquireUseRelease(
    openDatabase(operation),
    (database) =>
      Effect.callback<A, RtcClientKeyStore.RtcKeyStoreError>((resume) => {
        const transaction = database.transaction(STORE_NAME, mode);
        const request = run(transaction.objectStore(STORE_NAME));
        transaction.addEventListener("error", () =>
          resume(Effect.fail(keyStoreError(operation, transaction.error))),
        );
        transaction.addEventListener("abort", () =>
          resume(Effect.fail(keyStoreError(operation, transaction.error))),
        );
        // Resolve on commit, not on the request, so a write is durable before pairing goes on.
        transaction.addEventListener("complete", () =>
          resume(Effect.succeed(read(request.result))),
        );
      }),
    (database) => Effect.sync(() => database.close()),
  );

const make = RtcClientKeyStore.RtcClientKeyStore.of({
  get: Effect.fn("web.RtcClientKeyStore.get")(function* (connectionId: string) {
    return yield* withStore(
      "get",
      "readonly",
      (store) => store.get(connectionId),
      (result) => Option.fromNullishOr(result as WebRtcKeys | undefined),
    );
  }),
  put: Effect.fn("web.RtcClientKeyStore.put")(function* (connectionId: string, keys: RtcKeys) {
    const record = yield* Effect.sync((): WebRtcKeys => ({
      ...keys,
      sig: webKeyPair(keys.sig),
      kem: webKeyPair(keys.kem),
    }));
    yield* withStore(
      "put",
      "readwrite",
      (store) => store.put(record, connectionId),
      () => undefined,
    );
  }),
  remove: Effect.fn("web.RtcClientKeyStore.remove")(function* (connectionId: string) {
    yield* withStore(
      "remove",
      "readwrite",
      (store) => store.delete(connectionId),
      () => undefined,
    );
    const remaining = yield* withStore(
      "remove",
      "readonly",
      (store) => store.count(),
      (result) => result as number,
    );
    // The Service Worker only serves RTC environments; keep it off the app's loads without one.
    if (remaining === 0) yield* Effect.promise(() => unregisterWorker().catch(() => undefined));
  }),
});

export const layer = Layer.succeed(RtcClientKeyStore.RtcClientKeyStore, make);
