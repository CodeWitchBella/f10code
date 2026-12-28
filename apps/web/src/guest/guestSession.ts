// One guest link in one tab: joins it, keeps this browser connected to the shared thread, and says
// what it is doing. No React and no connection runtime: a guest link is never an environment.
import {
  GUEST_ROUTE_PREFIX,
  GuestSession,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  type GuestConnection,
  type GuestLink,
  type GuestRequestInit,
  isGuestRequestError,
  isRtcDialError,
  RtcDialError,
} from "@t3tools/client-runtime/rtc/guest";
import * as Schema from "effect/Schema";

import type { GuestDialBudget } from "./guestDialBudget";
import type { GuestAccess, GuestKeyStore } from "./guestKeyStore";
import type { GuestTransport } from "./guestTransport";

/** Why the page isn't connected. */
export type GuestTrouble =
  /** Nobody answered the link: the owner's computer is off, or the link is closed or expired. */
  | "join_unanswered"
  | "unreachable"
  | "signaling"
  | "clock"
  | "full"
  | "page_outdated"
  | "owner_outdated"
  | "browser_outdated"
  /** Guest links are off on the owner's computer for now; the keys stay good. */
  | "paused"
  | "failed";

interface Waiting {
  readonly trouble: GuestTrouble | null;
  /** Epoch ms of the next try, when that is far enough off to tell; else null. */
  readonly retryAt: number | null;
  /** Whether `retry` would do anything before then. */
  readonly canRetry: boolean;
}

const NOT_WAITING: Waiting = { trouble: null, retryAt: null, canRetry: false };

export type GuestSessionState =
  /** The link is good to use, and nothing happens until the guest joins. */
  | { readonly phase: "invited" }
  | ({ readonly phase: "joining" } & Waiting)
  /** This browser is in. `session` is null until the first connection. */
  | ({
      readonly phase: "joined";
      readonly session: GuestSession | null;
      readonly connected: boolean;
    } & Waiting)
  /** For good; this browser's keys for it are gone. */
  | { readonly phase: "ended" };

export interface GuestLinkSession {
  readonly shareId: string;
  readonly getState: () => GuestSessionState;
  readonly subscribe: (listener: () => void) => () => void;
  /** Uses the link. */
  readonly join: () => void;
  /** Tries again now instead of at `retryAt`. */
  readonly retry: () => void;
  readonly setName: (name: string) => Promise<void>;
  /**
   * A guest route's request, as `GuestConnection.request`. While the page reconnects a read waits
   * for the connection; a message fails, so the guest sees it wasn't sent.
   */
  readonly request: (path: string, init?: GuestRequestInit) => Promise<Response>;
  /** The share ended, as its stream says. */
  readonly end: () => void;
  readonly dispose: () => void;
}

/** After this many failures in a row. The last one stays, so a page left open costs little. */
const RETRY_DELAYS_MS = [2_000, 15_000, 60_000, 150_000, 300_000, 600_000];
/** A shorter wait than this looks like one long try. */
const TOLD_WAIT_MS = 20_000;
const PAUSED_CHECK_MS = 30_000;
const UNREADY_CHECK_MS = 5_000;
/** Asked after a tab was hidden this long: a computer that slept can hold a dead connection. */
const PROBE_AFTER_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;
/** The longest a guest link opens anything; the server's own time replaces it once connected. */
const LONGEST_ACCESS_MS = 86_400_000;

const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(GuestSession));

/** The gateway answered, which is what it counts. */
const wasAnswered = (error: unknown) =>
  !isRtcDialError(error) ||
  !["no_answer", "signaling_unavailable", "unverified_answers", "unsupported"].includes(
    error.reason,
  );

export function dialTrouble(error: unknown): GuestTrouble {
  if (!isRtcDialError(error)) return "failed";
  switch (error.reason) {
    case "no_answer":
      return error.stage === "pairing" ? "join_unanswered" : "unreachable";
    case "signaling_unavailable":
      return "signaling";
    case "unverified_answers":
      return error.stale === true ? "clock" : "unreachable";
    case "refused":
      return error.refusal === "guest_full"
        ? "full"
        : error.refusal === "orchestration_protocol_incompatible"
          ? (error.srv?.op ?? 0) > ORCHESTRATION_PROTOCOL_VERSION
            ? "page_outdated"
            : "owner_outdated"
          : "failed";
    case "dtls_stalled":
      return error.repeated === true ? "browser_outdated" : "unreachable";
    case "unsupported":
    case "certificate_unavailable":
      return "browser_outdated";
    default:
      return "unreachable";
  }
}

const toldWait = (at: number, canRetry: boolean) =>
  at - Date.now() < TOLD_WAIT_MS ? { retryAt: null, canRetry: false } : { retryAt: at, canRetry };

const isEnd = (error: unknown) =>
  (isGuestRequestError(error) &&
    (error.status === 401 || (error.status === 403 && error.reason === "inactive"))) ||
  (isRtcDialError(error) && error.reason === "refused" && error.refusal === "revoked");

export interface GuestSessionOptions {
  readonly shareId: string;
  /** Absent on a reload, which goes by the stored keys. */
  readonly link: GuestLink | null;
  readonly access: GuestAccess | null;
  readonly store: GuestKeyStore;
  readonly transport: GuestTransport;
  readonly budget: GuestDialBudget;
}

export function makeGuestLinkSession(options: GuestSessionOptions): GuestLinkSession {
  const { shareId, link, store, transport, budget } = options;
  let access = options.access;
  // A browser that keeps nothing (some private windows) holds its access in this tab alone.
  let stored = access !== null;
  let connection: GuestConnection | null = null;
  let failures = 0;
  let stopped = false;
  let running = false;
  let state: GuestSessionState =
    access === null
      ? { phase: "invited" }
      : { phase: "joined", session: null, connected: false, ...NOT_WAITING };
  const listeners = new Set<() => void>();
  const connectionWaiters = new Set<() => void>();
  /** Ends the wait of `run`, early when the guest asks or the page comes back. */
  let wake: (() => void) | null = null;

  const setState = (next: GuestSessionState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  const update = (waiting: Partial<Waiting & { session: GuestSession; connected: boolean }>) => {
    if (state.phase === "joining" || state.phase === "joined") setState({ ...state, ...waiting });
  };
  const releaseWaiters = () => {
    for (const waiter of connectionWaiters) waiter();
    connectionWaiters.clear();
  };

  const stop = () => {
    stopped = true;
    connection?.close();
    connection = null;
    wake?.();
    releaseWaiters();
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("online", onOnline);
  };

  const end = () => {
    if (stopped) return;
    stop();
    setState({ phase: "ended" });
    budget.clear();
    void store.remove(shareId).catch(() => undefined);
  };

  /** Waits until `at`, if there is one, or until woken. */
  const waitUntil = (at: number | null) =>
    new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        clearTimeout(timer);
        wake = null;
        resolve();
      };
      wake = done;
      if (at !== null) timer = setTimeout(done, Math.max(0, at - Date.now()));
    });
  const whenShown = async () => {
    while (!stopped && document.visibilityState === "hidden") {
      await waitUntil(null);
    }
  };

  let hiddenAt: number | null = null;
  const probe = async () => {
    const probed = connection;
    if (probed === null) return;
    try {
      await probed.request(`${GUEST_ROUTE_PREFIX}/session`, {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch (error) {
      if (isEnd(error)) end();
      else if (!isGuestRequestError(error)) probed.close();
    }
  };
  function onVisibility() {
    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }
    const hiddenFor = hiddenAt === null ? 0 : Date.now() - hiddenAt;
    hiddenAt = null;
    if (hiddenFor > PROBE_AFTER_MS) void probe();
    wake?.();
  }
  function onOnline() {
    wake?.();
  }

  const save = async (next: GuestAccess) => {
    access = next;
    if (!stored) return;
    await store.put(next);
  };

  const dial = async <A>(run: () => Promise<A>): Promise<A> => {
    const refund = budget.take(Date.now());
    try {
      return await run();
    } catch (error) {
      if (!wasAnswered(error)) refund();
      throw error;
    }
  };

  /** One tab joins; the others of this browser find its keys. */
  const enter = async (guestLink: GuestLink) => {
    const joinOnce = async () => {
      const found = await store.get(shareId, Date.now()).catch(() => null);
      if (found !== null) {
        stored = true;
        return found;
      }
      const joined = await dial(() => transport.join(guestLink));
      const fresh: GuestAccess = {
        shareId: guestLink.shareId,
        environmentId: joined.environmentId,
        pins: joined.pins,
        keys: joined.keys,
        expiresAt: Date.now() + LONGEST_ACCESS_MS,
      };
      stored = await store.put(fresh).then(
        () => true,
        () => false,
      );
      return fresh;
    };
    access = await ("locks" in navigator
      ? navigator.locks.request(`f10:guest-link:${shareId}`, joinOnce)
      : joinOnce());
    setState({ phase: "joined", session: null, connected: false, ...NOT_WAITING });
  };

  const readSession = async (from: GuestConnection) =>
    decodeSession(await (await from.request(`${GUEST_ROUTE_PREFIX}/session`)).json());

  const holdConnection = async (current: GuestAccess) => {
    const opened = await dial(() =>
      transport.connect(current, async (stun) => {
        const { stun: _stun, ...pins } = current.pins;
        await save({ ...current, pins: stun === undefined ? pins : { ...pins, stun } }).catch(
          () => undefined,
        );
      }),
    );
    if (stopped) return opened.close();
    connection = opened;
    void opened.closed.then(() => {
      if (connection !== opened) return;
      connection = null;
      update({ connected: false });
      wake?.();
    });
    for (;;) {
      let session: GuestSession;
      try {
        session = await readSession(opened);
      } catch (error) {
        if (isEnd(error)) return end();
        if (connection !== opened) throw new RtcDialError({ reason: "peer_failed" });
        // The connection is fine and the server isn't ready for the guest: ask it again.
        const paused = isGuestRequestError(error) && error.reason === "paused";
        const at = Date.now() + (paused ? PAUSED_CHECK_MS : UNREADY_CHECK_MS);
        update({ trouble: paused ? "paused" : "failed", ...toldWait(at, true) });
        await waitUntil(at);
        await whenShown();
        if (stopped || connection !== opened) return;
        continue;
      }
      failures = 0;
      const expiresAt = Date.parse(String(session.expiresAt));
      if (access !== null && access.expiresAt !== expiresAt) {
        await save({ ...access, expiresAt }).catch(() => undefined);
      }
      if (connection !== opened) return;
      update({ session, connected: true, ...NOT_WAITING });
      releaseWaiters();
      return opened.closed;
    }
  };

  const run = async () => {
    if (running || stopped) return;
    running = true;
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    while (!stopped) {
      await whenShown();
      // At this browser's own limit an early try would go unheard.
      for (let at = budget.nextAt(Date.now()); !stopped && at > Date.now();) {
        update(toldWait(at, false));
        await waitUntil(at);
        await whenShown();
        at = budget.nextAt(Date.now());
      }
      if (stopped) return;
      update({ retryAt: null, canRetry: false });
      try {
        if (access === null) {
          if (link === null) return;
          await enter(link);
        } else {
          // Another tab may have learned that the share ended.
          if (stored && (await store.get(shareId, Date.now()).catch(() => access)) === null) {
            return end();
          }
          if (access.expiresAt <= Date.now()) return end();
          await holdConnection(access);
        }
        continue;
      } catch (error) {
        if (stopped) return;
        if (isEnd(error)) return end();
        const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)]!;
        failures += 1;
        const budgetAt = budget.nextAt(Date.now());
        const at = Math.max(Date.now() + delay, budgetAt);
        update({ trouble: dialTrouble(error), ...toldWait(at, budgetAt <= Date.now()) });
        await waitUntil(at);
      }
    }
  };

  if (access !== null) void run();

  const whenConnected = async (signal: AbortSignal | undefined) => {
    while (connection === null || state.phase !== "joined" || !state.connected) {
      if (stopped) throw new TypeError("The guest link is closed.");
      await new Promise<void>((resolve, reject) => {
        connectionWaiters.add(resolve);
        signal?.addEventListener(
          "abort",
          () => {
            connectionWaiters.delete(resolve);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
    return connection;
  };

  const request: GuestLinkSession["request"] = async (path, init) => {
    init?.signal?.throwIfAborted();
    const current = init?.method === "POST" ? connection : await whenConnected(init?.signal);
    if (current === null) throw new TypeError("Not connected.");
    try {
      return await current.request(path, init);
    } catch (error) {
      if (isEnd(error)) end();
      throw error;
    }
  };

  return {
    shareId,
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    join: () => {
      if (state.phase !== "invited") return;
      setState({ phase: "joining", ...NOT_WAITING });
      void run();
    },
    retry: () => {
      wake?.();
    },
    setName: async (name) => {
      const response = await request(`${GUEST_ROUTE_PREFIX}/redeem`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name }),
      });
      update({ session: decodeSession(await response.json()) });
    },
    request,
    end,
    dispose: stop,
  };
}
