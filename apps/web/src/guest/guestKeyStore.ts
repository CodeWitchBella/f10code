import type { EnvironmentId, RtcEnvironmentPins, RtcGuestShareId } from "@t3tools/contracts";
import type { RtcKeys, WebRtcKeys } from "@t3tools/shared/rtc/protocol";
import { webKeyPair } from "@t3tools/shared/rtc/rtcCrypto";

/**
 * What this browser joined one guest link with. Kept per share in a database of its own, so the
 * user's environments never list it and the Service Worker never serves it, even when both are for
 * the same environment.
 */
export interface GuestAccess {
  readonly shareId: RtcGuestShareId;
  readonly environmentId: EnvironmentId;
  readonly pins: RtcEnvironmentPins;
  readonly keys: RtcKeys;
  /** Epoch ms after which nothing opens it; an upper bound until the server names the real one. */
  readonly expiresAt: number;
}

export interface GuestKeyStore {
  /** Also drops every guest access whose time is up, whichever share it is for. */
  readonly get: (shareId: string, now: number) => Promise<GuestAccess | null>;
  readonly put: (access: GuestAccess) => Promise<void>;
  readonly remove: (shareId: string) => Promise<void>;
}

const DATABASE_NAME = "f10:guest-links";
const DATABASE_VERSION = 1;
const STORE_NAME = "guests";

const openDatabase = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.addEventListener("error", () => reject(request.error));
    request.addEventListener("upgradeneeded", () =>
      request.result.createObjectStore(STORE_NAME, { keyPath: "shareId" }),
    );
    request.addEventListener("success", () => resolve(request.result));
  });

async function inTransaction<A>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<A>,
): Promise<A> {
  const database = await openDatabase();
  try {
    return await new Promise<A>((resolve, reject) => {
      const transaction = database.transaction(STORE_NAME, mode);
      const request = run(transaction.objectStore(STORE_NAME));
      transaction.addEventListener("error", () => reject(transaction.error));
      transaction.addEventListener("abort", () => reject(transaction.error));
      // On commit, not on the request, so the keys are kept before the page goes on.
      transaction.addEventListener("complete", () => resolve(request.result));
    });
  } finally {
    database.close();
  }
}

export const guestKeyStore: GuestKeyStore = {
  get: async (shareId, now) => {
    const all = await inTransaction<GuestAccess[]>("readonly", (store) => store.getAll());
    const live = all.filter((access) => access.expiresAt > now);
    for (const access of all)
      if (!live.includes(access)) await guestKeyStore.remove(access.shareId);
    return live.find((access) => access.shareId === shareId) ?? null;
  },
  put: async (access) => {
    // Structured clones of `CryptoKey`s: the private keys stay non-extractable.
    const keys: WebRtcKeys = {
      ...access.keys,
      sig: webKeyPair(access.keys.sig),
      kem: webKeyPair(access.keys.kem),
    };
    await inTransaction("readwrite", (store) => store.put({ ...access, keys }));
  },
  remove: async (shareId) => {
    await inTransaction("readwrite", (store) => store.delete(shareId));
  },
};
