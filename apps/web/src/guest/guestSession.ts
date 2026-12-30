// One guest link in one tab: joins it, keeps this browser connected to the shared thread, and says
// what it is doing. No React and no connection runtime: a guest link is never an environment.
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { GUEST_ROUTE_PREFIX, GuestSession } from "@t3tools/contracts/guestShare";
import {
  type GuestConnection,
  type GuestLink,
  type GuestRequestInit,
  isGuestRequestError,
  isRtcDialError,
  RtcDialError,
} from "@t3tools/client-runtime/rtc/guest";
import * as Schema from "effect/Schema";

import type { GuestDialBudget, GuestDialBudgets } from "./guestDialBudget";
import {
  type GuestAccess,
  type GuestKeyStore,
  isForLink,
  isLongOver,
  LONGEST_ACCESS_MS,
} from "./guestKeyStore";
import type { GuestTabs } from "./guestTabs";
import type { GuestTransport } from "./guestTransport";

/** Why the page isn't connected. */
export type GuestTrouble =
  /** Nobody answered the link: the owner's computer is off, or the link is closed or expired. */
  | "join_unanswered"
  | "unreachable"
  /** Unreachable, and by this device's clock the link's time is up. */
  | "time_up"
  | "signaling"
  | "clock"
  | "full"
  | "page_outdated"
  | "owner_outdated"
  | "browser_outdated"
  /** Other tabs of this browser hold every connection it may have. */
  | "tabs"
  /** This browser dialed so often that the gateway wouldn't answer it yet. */
  | "too_often"
  /** Guest links are off on the owner's computer for now; the keys stay good. */
  | "paused"
  | "failed";

interface Waiting {
  readonly trouble: GuestTrouble | null;
  /**
   * Epoch ms of the next try, when that is far enough off to tell; null when it is soon.
   * "asked": only once the guest calls `retry`, since trying again by itself wouldn't help.
   */
  readonly retryAt: number | "asked" | null;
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
  /** Resolves once connected; rejects when `signal` aborts or the link is closed. */
  readonly connected: (signal: AbortSignal) => Promise<unknown>;
  /** Asks whether the connection still answers, and makes a new one if it doesn't. */
  readonly check: () => void;
  /** The share ended, as its stream says. */
  readonly end: () => void;
  readonly dispose: () => void;
}

/** After this many failures in a row. The last one stays, so a page left open costs little. */
const RETRY_DELAYS_MS = [2_000, 15_000, 60_000, 150_000, 300_000, 600_000];
/** Without access yet, a page left open all night still leaves the link's joins to others. */
const JOIN_RETRY_DELAYS_MS = [...RETRY_DELAYS_MS, 1_800_000, 3_600_000];
/** Trying again changes nothing until someone acts, and each try takes an answer from other guests. */
const ONLY_WHEN_ASKED: ReadonlySet<GuestTrouble> = new Set([
  "full",
  "page_outdated",
  "owner_outdated",
  "browser_outdated",
]);
/** A shorter wait than this looks like one long try. */
const TOLD_WAIT_MS = 20_000;
const PAUSED_CHECK_MS = 30_000;
const UNREADY_CHECK_MS = 5_000;
const TABS_CHECK_MS = 10_000;
/** Waits this long for another tab that is joining. */
const JOIN_LOCK_TIMEOUT_MS = 90_000;
/** For the few small answers that the page can't go on without. */
const ANSWER_TIMEOUT_MS = 20_000;
/** Asked after a tab was hidden this long: a computer that slept can hold a dead connection. */
const PROBE_AFTER_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;

const decodeSession = Schema.decodeUnknownSync(Schema.toCodecJson(GuestSession));

async function withDeadline<A>(ms: number, run: (signal: AbortSignal) => Promise<A>): Promise<A> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("No answer in time.", "TimeoutError")),
    ms,
  );
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/** The offer may have reached the gateway, which then counted it even if its answer got lost. */
const mayHaveBeenHeard = (error: unknown) =>
  !isRtcDialError(error) || !["signaling_unavailable", "unsupported"].includes(error.reason);

/** The gateway answered, which is what it counts. */
const wasAnswered = (error: unknown) =>
  mayHaveBeenHeard(error) &&
  !(isRtcDialError(error) && ["no_answer", "unverified_answers"].includes(error.reason));

function dialTrouble(error: unknown): GuestTrouble {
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
  /** This browser's, for the computer `link` names. */
  readonly access: GuestAccess | null;
  readonly store: GuestKeyStore;
  readonly transport: GuestTransport;
  readonly budgets: GuestDialBudgets;
  readonly tabs: GuestTabs;
}

export function makeGuestLinkSession(options: GuestSessionOptions): GuestLinkSession {
  const { shareId, link, store, transport, budgets, tabs } = options;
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
  let asked = false;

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
    budgets.connects.clear();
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

  const waitUntilAsked = async () => {
    asked = false;
    while (!stopped && !asked) await waitUntil(null);
  };

  let hiddenAt: number | null = null;
  const probe = async () => {
    const probed = connection;
    if (probed === null) return;
    try {
      await withDeadline(PROBE_TIMEOUT_MS, (signal) =>
        probed.request(`${GUEST_ROUTE_PREFIX}/session`, { signal, urgent: true }),
      );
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

  const dial = async <A>(
    budget: GuestDialBudget,
    counts: (error: unknown) => boolean,
    run: () => Promise<A>,
  ): Promise<A> => {
    const refund = budget.take(Date.now());
    try {
      return await run();
    } catch (error) {
      if (!counts(error)) refund();
      throw error;
    }
  };

  /** One tab joins; the others of this browser find its keys. */
  const enter = async (guestLink: GuestLink) => {
    const joinOnce = async () => {
      const found = await store.get(shareId, Date.now()).catch(() => null);
      if (found !== null && isForLink(found, guestLink)) {
        stored = true;
        return found;
      }
      const joined = await dial(budgets.joins, mayHaveBeenHeard, () => transport.join(guestLink));
      // The gateway counts for each browser's keys, and the join was the first of these.
      budgets.connects.clear();
      budgets.connects.take(Date.now());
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
    if ("locks" in navigator) {
      const waiting = new AbortController();
      const timer = setTimeout(() => waiting.abort(), JOIN_LOCK_TIMEOUT_MS);
      access = await navigator.locks
        .request(`f10:guest-link:${shareId}`, { signal: waiting.signal }, () => {
          clearTimeout(timer);
          return joinOnce();
        })
        .finally(() => clearTimeout(timer));
    } else {
      access = await joinOnce();
    }
    failures = 0;
    setState({ phase: "joined", session: null, connected: false, ...NOT_WAITING });
  };

  const readSession = (from: GuestConnection) =>
    withDeadline(ANSWER_TIMEOUT_MS, async (signal) => {
      const response = await from.request(`${GUEST_ROUTE_PREFIX}/session`, {
        signal,
        urgent: true,
      });
      return decodeSession(await response.json());
    });

  const holdConnection = async (current: GuestAccess) => {
    const opened = await dial(budgets.connects, wasAnswered, () =>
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
        if (connection !== opened || !isGuestRequestError(error)) {
          opened.close();
          throw new RtcDialError({ reason: "peer_failed" });
        }
        // The connection is fine and the server isn't ready for the guest: ask it again.
        const paused = error.reason === "paused";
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
      if (access !== null && (await tabs.full().catch(() => false))) {
        update({ ...NOT_WAITING, trouble: "tabs" });
        await waitUntil(Date.now() + TABS_CHECK_MS);
        continue;
      }
      if (stopped) return;
      if ("trouble" in state && state.trouble === "tabs") update(NOT_WAITING);
      const budget = access === null ? budgets.joins : budgets.connects;
      // At this browser's own limit an early try would go unheard.
      const dialAt = budget.nextAt(Date.now());
      if (dialAt > Date.now()) {
        const wait = toldWait(dialAt, false);
        const trouble = "trouble" in state ? state.trouble : null;
        update({ ...wait, trouble: trouble ?? (wait.retryAt === null ? null : "too_often") });
        await waitUntil(dialAt);
        continue;
      }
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
          if (isLongOver(access, Date.now())) return end();
          const release = tabs.hold();
          await holdConnection(access).finally(release);
        }
        continue;
      } catch (error) {
        if (stopped) return;
        if (isEnd(error)) return end();
        const cause = dialTrouble(error);
        const trouble =
          cause === "unreachable" && access !== null && access.expiresAt <= Date.now()
            ? "time_up"
            : cause;
        if (ONLY_WHEN_ASKED.has(trouble)) {
          update({ trouble, retryAt: "asked", canRetry: true });
          await waitUntilAsked();
          continue;
        }
        const delays = access === null ? JOIN_RETRY_DELAYS_MS : RETRY_DELAYS_MS;
        const delay = delays[Math.min(failures, delays.length - 1)]!;
        failures += 1;
        const budgetAt = budget.nextAt(Date.now());
        const at = Math.max(Date.now() + delay, budgetAt);
        update({ trouble, ...toldWait(at, budgetAt <= Date.now()) });
        await waitUntil(at);
      }
    }
  };

  if (access !== null) void run();

  const whenConnected = async (signal: AbortSignal | undefined) => {
    signal?.throwIfAborted();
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
      asked = true;
      wake?.();
    },
    setName: async (name) => {
      const session = await withDeadline(ANSWER_TIMEOUT_MS, async (signal) => {
        const response = await request(`${GUEST_ROUTE_PREFIX}/redeem`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
          signal,
          urgent: true,
        });
        return decodeSession(await response.json());
      });
      update({ session });
    },
    request,
    connected: whenConnected,
    check: () => void probe(),
    end,
    dispose: stop,
  };
}
