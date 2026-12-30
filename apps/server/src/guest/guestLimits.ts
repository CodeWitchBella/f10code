import type { AuthSessionId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/** A browser has at most four connections (f10-gateway), and a page opens the thread once on each. */
const THREAD_STREAMS_PER_BROWSER = 4;
/** Commands expanded at once, over all of a browser's tabs. */
const COMMAND_STREAMS_PER_BROWSER = 16;
/** Shares whose limits are kept while nothing of theirs is open. */
const IDLE_SHARES_KEPT = 64;

/** A burst, then one each `everyMs`. */
interface Rate {
  readonly burst: number;
  readonly everyMs: number;
}
/**
 * Each one reads and sends a window of the thread, up to a few MB. Enough for every browser of a
 * guest to come back at once after a restart, with a few commands open in each.
 */
const READS: Rate = { burst: 40, everyMs: 1_000 };
/** Each one may write to the owner's database. The owner answers every third, so a person can't reach it. */
const WRITES: Rate = { burst: 30, everyMs: 2_000 };

class Spent {
  /** When the whole burst is there again. */
  private wholeAt = 0;

  take({ burst, everyMs }: Rate, now: number): boolean {
    if (this.wholeAt - now > (burst - 1) * everyMs) return false;
    this.wholeAt = Math.max(this.wholeAt, now) + everyMs;
    return true;
  }
}

/** The open streams of one browser. */
interface Browser {
  /** Oldest first. */
  readonly threads: Set<Deferred.Deferred<void>>;
  commands: number;
}

/**
 * What one guest may use of the server, in memory. Anyone the link was passed on to is the guest,
 * so it bounds what a page that never stops asking costs the owner.
 */
class ShareLimits {
  private readonly reads = new Spent();
  private readonly writes = new Spent();
  /** By gateway session. f10-gateway lets a share have eight. */
  private readonly browsers = new Map<AuthSessionId, Browser>();
  private sending = false;

  get idle() {
    return this.browsers.size === 0 && !this.sending;
  }

  takeRead = (now: number) => this.reads.take(READS, now);
  takeWrite = (now: number) => this.writes.take(WRITES, now);

  /** One message at a time; false while another is on its way. */
  startSending(): boolean {
    if (this.sending) return false;
    this.sending = true;
    return true;
  }
  stopSending() {
    this.sending = false;
  }

  private browser(id: AuthSessionId): Browser {
    let browser = this.browsers.get(id);
    if (browser === undefined) {
      browser = { threads: new Set(), commands: 0 };
      this.browsers.set(id, browser);
    }
    return browser;
  }
  private forget(id: AuthSessionId, { threads, commands }: Browser) {
    if (threads.size === 0 && commands === 0) this.browsers.delete(id);
  }

  /**
   * Counts a thread stream until `closeThread`. Past the limit it replaces the browser's oldest one,
   * which completes that one's `replaced`: a reload may leave its stream behind for a while.
   */
  openThread(id: AuthSessionId, replaced: Deferred.Deferred<void>) {
    const { threads } = this.browser(id);
    if (threads.size >= THREAD_STREAMS_PER_BROWSER) {
      const [oldest] = threads;
      threads.delete(oldest!);
      Deferred.doneUnsafe(oldest!, Effect.void);
    }
    threads.add(replaced);
  }
  closeThread(id: AuthSessionId, replaced: Deferred.Deferred<void>) {
    const browser = this.browsers.get(id);
    if (browser === undefined) return;
    browser.threads.delete(replaced);
    this.forget(id, browser);
  }

  hasRoomForCommand = (id: AuthSessionId) =>
    (this.browsers.get(id)?.commands ?? 0) < COMMAND_STREAMS_PER_BROWSER;
  /** False past the limit: replacing one would have the page's rows push each other out forever. */
  openCommand(id: AuthSessionId): boolean {
    if (!this.hasRoomForCommand(id)) return false;
    this.browser(id).commands += 1;
    return true;
  }
  closeCommand(id: AuthSessionId) {
    const browser = this.browsers.get(id);
    if (browser === undefined) return;
    browser.commands -= 1;
    this.forget(id, browser);
  }
}

/** The limits of each share, by share. */
export const makeGuestLimits = () => {
  const shares = new Map<GuestShareId, ShareLimits>();
  return (guest: GuestShareId): ShareLimits => {
    let limits = shares.get(guest);
    if (limits === undefined) {
      for (const [id, other] of shares) {
        if (shares.size < IDLE_SHARES_KEPT) break;
        if (other.idle) shares.delete(id);
      }
      limits = new ShareLimits();
      shares.set(guest, limits);
    }
    return limits;
  };
};
