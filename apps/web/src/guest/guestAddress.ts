// The first import of `bootstrap.ts`, and free of imports itself: a guest link's fragment holds its
// code, so it leaves the address bar and the tab's back list before any other code of the app runs.
// The browser's own list of visited pages keeps the whole link: a page can't take it out of there.
import { isGuestPage } from "../guestPage";

export interface GuestAddress {
  /** What followed the `#` of the link this load came from, or null without one. */
  readonly fragment: string | null;
  /** The share, when the address names one. It opens nothing by itself. */
  readonly shareId: string | null;
}

/**
 * Leaves only the share in the address, so a reload or a bookmark finds this browser's keys for it.
 * Behind the `#`, since a query would go to the server that hosts the page.
 */
export function takeGuestAddress(
  location: Pick<Location, "hash" | "pathname">,
  history: Pick<History, "replaceState" | "state">,
): GuestAddress {
  const fragment = location.hash.slice(1);
  const params = new URLSearchParams(fragment);
  const named = params.get("g");
  const shareId = named !== null && /^[A-Za-z0-9_-]{22}$/.test(named) ? named : null;
  history.replaceState(
    history.state,
    "",
    shareId === null ? location.pathname : `${location.pathname}#g=${shareId}`,
  );
  const reference = shareId !== null && params.size === 1;
  return { fragment: fragment === "" || reference ? null : fragment, shareId };
}

export const guestAddress: GuestAddress | null =
  typeof window !== "undefined" && window.location.pathname !== undefined && isGuestPage()
    ? takeGuestAddress(window.location, window.history)
    : null;
