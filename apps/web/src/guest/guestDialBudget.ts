// f10-gateway answers one guest browser four times at once, then once per two minutes, at most 40
// times a day, and is silent past that. The page counts the same way, over all tabs of the share, so
// it waits instead of asking in vain and can say when it tries again.
const BURST = 4;
const REFILL_MS = 120_000;
const CONNECTS_PER_DAY = 40;
/** Joins use new keys each time, so all of a link's browsers share the gateway's 60 a day. */
const JOINS_PER_DAY = 30;
const DAY_MS = 86_400_000;
/** The gateway counts a dial when it answers, a little after the page started it. */
const MARGIN_MS = 5_000;

/** When the next dial may start, given when the earlier ones did (oldest first). */
export function nextGuestDialAt(
  dials: ReadonlyArray<number>,
  now: number,
  perDay = CONNECTS_PER_DAY,
): number {
  const today = dials.filter((at) => at > now - DAY_MS);
  // When the bucket would be full again: each dial pushes that one refill further.
  const fullAt = today.reduce((full, at) => Math.max(full, at) + REFILL_MS, 0);
  const bucketAt = today.length === 0 ? now : fullAt - (BURST - 1) * REFILL_MS;
  const dayAt = today.length < perDay ? now : today[today.length - perDay]! + DAY_MS;
  const at = Math.max(bucketAt, dayAt);
  return at <= now ? now : at + MARGIN_MS;
}

export interface GuestDialBudget {
  readonly nextAt: (now: number) => number;
  /** Counts a dial; the returned function takes it back when the gateway never answered. */
  readonly take: (now: number) => () => void;
  readonly clear: () => void;
}

export interface GuestDialBudgets {
  readonly joins: GuestDialBudget;
  readonly connects: GuestDialBudget;
}

export const guestDialBudgets = (shareId: string): GuestDialBudgets => ({
  joins: dialBudget(`f10:guest-joins:${shareId}`, JOINS_PER_DAY),
  connects: dialBudget(`f10:guest-dials:${shareId}`, CONNECTS_PER_DAY),
});

function dialBudget(key: string, perDay: number): GuestDialBudget {
  let own: ReadonlyArray<number> = [];
  const read = (now: number): ReadonlyArray<number> => {
    try {
      const stored: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(stored)) {
        // A time ahead of the clock was written before the clock was set back.
        own = stored.filter((at) => typeof at === "number" && at > now - DAY_MS && at <= now);
      }
    } catch {}
    return own;
  };
  const write = (dials: ReadonlyArray<number>) => {
    own = dials;
    try {
      if (dials.length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(dials));
    } catch {}
  };
  return {
    nextAt: (now) => nextGuestDialAt(read(now), now, perDay),
    take: (now) => {
      write([...read(now), now]);
      return () => {
        const dials = read(Date.now());
        const index = dials.lastIndexOf(now);
        if (index !== -1) write(dials.toSpliced(index, 1));
      };
    },
    clear: () => write([]),
  };
}
