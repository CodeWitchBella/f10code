import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import {
  type GuestConnection,
  type GuestLink,
  RtcDialError,
} from "@t3tools/client-runtime/rtc/guest";
import { describe, expect, it, vi } from "vite-plus/test";

import { guestDialBudgets } from "./guestDialBudget";
import { followGuestEvents } from "./guestEvents";
import { type GuestAccess, isForLink } from "./guestKeyStore";
import { makeGuestLinkSession } from "./guestSession";
import type { GuestTransport } from "./guestTransport";

const NOW = 1_800_000_000_000;
const SECOND = 1_000;
const HOUR = 3_600 * SECOND;
const SHARE_ID = RtcGuestShareId.make("q83vEjRWeJASNFZ4kBI0Vg");

const accessTo = (computer: string, expiresAt = NOW + HOUR) =>
  ({
    shareId: SHARE_ID,
    environmentId: EnvironmentId.make(computer),
    pins: { keys: { sig: `${computer}-sig`, kem: `${computer}-kem` } },
    keys: {},
    expiresAt,
  }) as unknown as GuestAccess;
const link = {
  shareId: SHARE_ID,
  fragment: { env: "owner" },
  keys: { sig: "owner-sig", kem: "owner-kem" },
} as unknown as GuestLink;

/** Never answers a request, until its signal aborts. */
const hangingConnection = (): GuestConnection => {
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  return {
    request: (_path, init) =>
      new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      }),
    closed,
    close: resolve,
  };
};

/** A visible tab with a clock the test moves. */
function openTab(options: { readonly kept: GuestAccess | null; readonly error?: RtcDialError }) {
  vi.useFakeTimers({ now: NOW });
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", {});
  let kept = options.kept;
  const answer = async () => {
    if (options.error !== undefined) throw options.error;
  };
  const join = vi
    .fn<GuestTransport["join"]>(() => answer().then(() => accessTo("owner")))
    .mockName("join");
  const connect = vi
    .fn<GuestTransport["connect"]>(() => answer().then(hangingConnection))
    .mockName("connect");
  const session = makeGuestLinkSession({
    shareId: SHARE_ID,
    link,
    access: kept !== null && isForLink(kept, link) ? kept : null,
    store: {
      get: async () => kept,
      put: async (next) => {
        kept = next;
      },
      remove: async () => {
        kept = null;
      },
    },
    transport: { join, connect },
    budgets: guestDialBudgets(SHARE_ID),
    tabs: { full: async () => false, hold: () => () => {} },
  });
  return {
    session,
    join,
    connect,
    kept: () => kept,
    pass: (ms: number) => vi.advanceTimersByTimeAsync(ms),
    [Symbol.dispose]: () => {
      session.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    },
  };
}

describe("makeGuestLinkSession", () => {
  it("asks the owner's computer when only this device's clock says the time is up", async () => {
    const access = accessTo("owner", NOW - HOUR);
    using tab = openTab({
      kept: access,
      error: new RtcDialError({ reason: "no_answer", stage: "answer" }),
    });
    await tab.pass(0);
    expect(tab.connect).toHaveBeenCalledOnce();
    expect(tab.kept()).toBe(access);
    expect(tab.session.getState()).toMatchObject({ phase: "joined", trouble: "time_up" });
  });

  it.each([
    ["the guest's places are taken", { reason: "refused", refusal: "guest_full" }, 1],
    [
      "the versions don't match",
      { reason: "refused", refusal: "orchestration_protocol_incompatible" },
      1,
    ],
    // Half of what the gateway answers for the whole link.
    ["nobody answers", { reason: "no_answer", stage: "pairing" }, 30],
  ] as const)(
    "leaves the link's joins to others over a day when %s",
    async (_case, error, most) => {
      using tab = openTab({ kept: null, error: new RtcDialError(error) });
      tab.session.join();
      await tab.pass(24 * HOUR - 1);
      const joins = tab.join.mock.calls.length;
      expect(joins).toBeGreaterThan(0);
      expect(joins).toBeLessThanOrEqual(most);
      if (most > 1) return;
      tab.session.retry();
      await tab.pass(0);
      expect(tab.join).toHaveBeenCalledTimes(2);
    },
  );

  it("dials again, and says so, when the connection opens but never answers", async () => {
    using tab = openTab({ kept: accessTo("owner") });
    await tab.pass(21 * SECOND);
    expect(tab.session.getState()).toMatchObject({ connected: false, trouble: "unreachable" });
    await tab.pass(3 * SECOND);
    expect(tab.connect).toHaveBeenCalledTimes(2);
  });

  // Whoever knows a share id could have sent a link of their own with it first.
  it("joins anew when the keys kept for the share are another computer's", async () => {
    using tab = openTab({ kept: accessTo("someone-else") });
    expect(tab.session.getState()).toMatchObject({ phase: "invited" });
    tab.session.join();
    await tab.pass(0);
    expect(tab.join).toHaveBeenCalledOnce();
    expect(tab.connect.mock.calls[0]![0].environmentId).toBe("owner");
  });
});

it("opens a silent stream again and tells the page", async () => {
  using _clock = { [Symbol.dispose]: () => vi.useRealTimers() };
  vi.useFakeTimers({ now: NOW });
  const connection = hangingConnection();
  const request = vi.fn<GuestConnection["request"]>(connection.request).mockName("request");
  const check = vi.fn<() => void>().mockName("check");
  const onTrouble = vi.fn<() => void>().mockName("onTrouble");
  const page = new AbortController();
  const following = followGuestEvents(
    { request, check, connected: async () => undefined },
    "/api/guest/stream",
    { signal: page.signal, onData: () => undefined, onTrouble },
  );
  await vi.advanceTimersByTimeAsync(20 * SECOND);
  expect(check).toHaveBeenCalledOnce();
  expect(onTrouble).toHaveBeenCalledExactlyOnceWith(null);
  await vi.advanceTimersByTimeAsync(SECOND);
  expect(request).toHaveBeenCalledTimes(2);
  page.abort();
  await following;
});
