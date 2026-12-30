import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RtcEnvironmentPins, RtcGuestShareId } from "@t3tools/contracts/rtc";
import type { GuestLink } from "@t3tools/client-runtime/rtc/guest";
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

/** The longest a guest link opens anything; the server's own time replaces it once connected. */
export const LONGEST_ACCESS_MS = 86_400_000;

/**
 * Whether nothing can open it any more, going by this device's clock alone. That may be wrong, so
 * the keys are kept as long again past the end, and until then only the owner's computer tells.
 */
export const isLongOver = (access: GuestAccess, now: number) =>
  access.expiresAt + LONGEST_ACCESS_MS <= now;

/** Whether `access` is for the computer that `link` names. A share id alone is anyone's to write. */
export const isForLink = (access: GuestAccess, link: GuestLink) =>
  access.environmentId === link.fragment.env &&
  access.pins.keys.sig === link.keys.sig &&
  access.pins.keys.kem === link.keys.kem;

export interface GuestKeyStore {
  /** Also drops every guest access that is long over, whichever share it is for. */
  readonly get: (shareId: string, now: number) => Promise<GuestAccess | null>;
  readonly put: (access: GuestAccess) => Promise<void>;
  readonly remove: (shareId: string) => Promise<void>;
}

const DATABASE_NAME = "f10:guest-links";
const DATABASE_VERSION = 1;
const STORE_NAME = "guests";
/** Some private windows never answer. */
const ANSWER_TIMEOUT_MS = 5_000;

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
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silent = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("The key store didn't answer.")), ANSWER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([transact(mode, run), silent]);
  } finally {
    clearTimeout(timer);
  }
}

async function transact<A>(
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
    const live = all.filter((access) => !isLongOver(access, now));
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
