import { GUEST_ROUTE_PREFIX } from "@t3tools/contracts/guestShare";
import { isGuestRequestError } from "@t3tools/client-runtime/rtc/guest";

import { localFileUrl } from "../components/files/archiveImageUrl";
import type { PageMedia } from "../components/media/pageMedia";
import type { GuestLinkSession } from "./guestSession";

/** What nothing on the page shows any more is kept up to this, so scrolling back asks for nothing. */
const UNUSED_BYTES_LIMIT = 64 * 1024 * 1024;
const TRIES = 5;

/** What a browser may show from a blob URL. Anything else it was sent stays bytes. */
const PICTURE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  // `localFileUrl` gives it a data URL, which has no origin wherever it is opened.
  "image/svg+xml",
]);

/**
 * The file without the type the owner's computer gave it: opened on its own, a blob URL is a page
 * of this app's origin.
 */
export const asBytes = (file: Blob) => file.slice(0, file.size, "application/octet-stream");

const asPicture = (file: Blob) => {
  const type = file.type.split(";", 1)[0]!.trim().toLowerCase();
  return PICTURE_TYPES.has(type) ? file.slice(0, file.size, type) : asBytes(file);
};

interface Entry {
  readonly controller: AbortController;
  readonly url: Promise<string>;
  loaded: { readonly bytes: number; readonly revoke: () => void } | null;
  users: number;
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(signal.reason);
    });
  });

export async function readGuestFile(
  session: Pick<GuestLinkSession, "request">,
  path: string,
  signal: AbortSignal,
): Promise<Blob> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await (await session.request(path, { signal })).blob();
    } catch (error) {
      signal.throwIfAborted();
      // A lost connection or a busy server passes; any other refusal is about the file.
      const passes = !isGuestRequestError(error) || error.status === 429;
      if (!passes || attempt === TRIES) throw error;
      await sleep(attempt * 1_000, signal);
    }
  }
}

/**
 * The page's pictures, read over the encrypted connection and shown from blob URLs. Not through the
 * Service Worker: private windows can lack it, and it serves the user's own environments.
 */
export function makeGuestMedia(
  session: Pick<GuestLinkSession, "request">,
): PageMedia & { readonly dispose: () => void } {
  // In the order they were last used.
  const entries = new Map<string, Entry>();

  const drop = (path: string, entry: Entry) => {
    entries.delete(path);
    entry.controller.abort();
    entry.loaded?.revoke();
  };
  const trim = () => {
    let unused = 0;
    for (const entry of entries.values()) {
      if (entry.users === 0) unused += entry.loaded?.bytes ?? 0;
    }
    for (const [path, entry] of entries) {
      if (entry.users > 0) continue;
      // Not loaded yet: nobody waits for it any more.
      if (entry.loaded !== null && unused <= UNUSED_BYTES_LIMIT) continue;
      unused -= entry.loaded?.bytes ?? 0;
      drop(path, entry);
    }
  };
  const open = (path: string): Entry => {
    const found = entries.get(path);
    if (found !== undefined) {
      entries.delete(path);
      entries.set(path, found);
      return found;
    }
    const controller = new AbortController();
    const entry: Entry = {
      controller,
      loaded: null,
      users: 0,
      url: readGuestFile(session, path, controller.signal).then(async (blob) => {
        const { url, revoke } = await localFileUrl(asPicture(blob), "");
        if (controller.signal.aborted) {
          revoke();
          controller.signal.throwIfAborted();
        }
        entry.loaded = { bytes: blob.size, revoke };
        return url;
      }),
    };
    entry.url.catch(() => {
      if (entries.get(path) === entry) entries.delete(path);
    });
    entries.set(path, entry);
    return entry;
  };

  return {
    loads: (src) => src.startsWith(`${GUEST_ROUTE_PREFIX}/`),
    acquire: (path) => {
      const entry = open(path);
      entry.users += 1;
      return {
        url: entry.url,
        release: () => {
          entry.users -= 1;
          trim();
        },
      };
    },
    dispose: () => {
      for (const [path, entry] of entries) drop(path, entry);
    },
  };
}
