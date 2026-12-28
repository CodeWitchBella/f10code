/** f10-gateway drops, without a word, what one guest browser dials past this many connections. */
const CONNECTED_TABS = 4;

/** The tabs of this browser that hold or make a connection for one share. */
export interface GuestTabs {
  /** Whether another connection would go unanswered. */
  readonly full: () => Promise<boolean>;
  /** Counts this tab until the returned function is called or the tab is gone. */
  readonly hold: () => () => void;
}

/** Counted with shared locks, since the browser drops those of a tab that crashed. */
export function guestTabs(shareId: string): GuestTabs {
  const name = `f10:guest-connection:${shareId}`;
  if (!("locks" in navigator)) return { full: async () => false, hold: () => () => {} };
  return {
    full: async () => {
      const { held = [] } = await navigator.locks.query();
      return held.filter((lock) => lock.name === name).length >= CONNECTED_TABS;
    },
    hold: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      navigator.locks.request(name, { mode: "shared" }, () => promise).catch(() => undefined);
      return resolve;
    },
  };
}
