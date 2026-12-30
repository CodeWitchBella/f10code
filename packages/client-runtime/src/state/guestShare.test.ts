import { EnvironmentId, GuestShareId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource } from "gt-i18n";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { recordServerClock } from "../clock.ts";
import {
  canShareWithGuest,
  guestAccessLoss,
  guestShareActionApplies,
  guestShareActionId,
  guestShareEnded,
  guestShareExpiresIn,
  guestShareView,
  parseGuestShareActionId,
  readGuestShareView,
} from "./guestShare.ts";
import type { EnvironmentThreadShell } from "./models.ts";

describe("canShareWithGuest", () => {
  it("requires permission and the beta", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
  });
});

const expiresAt = "2026-12-29T12:00:00.000Z";
const HOUR = 3_600_000;
const share = (id: string, linkOpen: boolean, guestName: string | null) => ({
  id: GuestShareId.make(id),
  linkOpen,
  guestName,
  expiresAt,
});

describe("guestShareView", () => {
  const view = (linkOpen: boolean, guestName: string | null, ended = false) => {
    const { status, actions } = guestShareView(share("share", linkOpen, guestName), ended)!;
    return [status, ...actions];
  };

  it("offers only what still ends something", () => {
    expect(view(true, null)).toEqual(["open", "revoke-guest-link"]);
    expect(view(true, "Sam")).toEqual(["joined", "revoke-guest-link", "remove-guest"]);
    expect(view(false, "Sam")).toEqual(["joined", "remove-guest"]);
    // Someone may have joined and has no name yet, so there is still a way to end it.
    expect(view(false, null)).toEqual(["closed", "remove-guest"]);
    expect(view(true, "Sam", true)).toEqual(["ended", "clear-guest"]);
  });
});

describe("a shared thread", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // The environment's clock says one hour is left; this device's is `ahead` of it.
  function setup(environment: string, ahead: number) {
    const environmentId = EnvironmentId.make(environment);
    const now = Date.parse(expiresAt) - HOUR + ahead;
    vi.useFakeTimers({ now });
    const learnClock = () =>
      recordServerClock(environmentId, {
        serverTimeMs: now - ahead,
        requestedAtMs: now,
        receivedAtMs: now,
      });
    const thread = (
      id: string,
      guestShare: ReturnType<typeof share> | null,
      lineage: Partial<EnvironmentThreadShell["lineage"]> = {},
      pendingGuestMessageCount = 0,
    ) => ({
      id: ThreadId.make(id),
      environmentId,
      guestShare,
      pendingGuestMessageCount,
      lineage: {
        rootThreadId: ThreadId.make(id),
        parentThreadId: null,
        relationshipToParent: null,
        ...lineage,
      },
    });
    return { environmentId, learnClock, thread };
  }

  it("ends by the environment's clock, not by this device's", () => {
    const { environmentId, learnClock } = setup("clock-ahead", 2 * HOUR);
    const guest = share("share", true, "Sam");
    const ended = guestShareEnded(environmentId, guest);
    const changed = vi.fn();
    const unsubscribe = ended.subscribe(changed);
    // The list comes from the cache first, before the environment said what time it is.
    expect(ended.getSnapshot()).toBe(false);
    learnClock();
    expect(changed).toHaveBeenCalled();
    expect(ended.getSnapshot()).toBe(false);
    expect(
      guestShareExpiresIn(
        environmentId,
        Date.parse(expiresAt),
        Date.parse(expiresAt) + HOUR,
        mSource,
      ),
    ).toBe("Expires in 1h 0m");
    expect(readGuestShareView(environmentId, guest)?.actions).toEqual([
      "revoke-guest-link",
      "remove-guest",
    ]);
    vi.advanceTimersByTime(HOUR);
    expect(ended.getSnapshot()).toBe(true);
    unsubscribe();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an open menu from acting on a share that replaced or outlived the one it showed", () => {
    const { environmentId, learnClock } = setup("menu", 0);
    learnClock();
    const shown = GuestShareId.make("shown");
    expect(parseGuestShareActionId(guestShareActionId("remove-guest", shown))).toEqual({
      action: "remove-guest",
      shownShareId: shown,
    });
    expect(parseGuestShareActionId("delete")).toBeNull();
    const read = (id: string, linkOpen: boolean) =>
      readGuestShareView(environmentId, share(id, linkOpen, "Sam"));
    expect(guestShareActionApplies("revoke-guest-link", shown, read("shown", true))).toBe(true);
    expect(guestShareActionApplies("revoke-guest-link", shown, read("other", true))).toBe(false);
    expect(guestShareActionApplies("remove-guest", shown, read("other", true))).toBe(false);
    expect(guestShareActionApplies("clear-guest", shown, read("shown", true))).toBe(false);
    expect(guestShareActionApplies("remove-guest", shown, null)).toBe(false);
  });

  it("asks before a thread is archived or deleted whenever a guest would lose something", () => {
    const { learnClock, thread } = setup("loss", 2 * HOUR);
    learnClock();
    const plain = thread("plain", null);
    const shared = thread("shared", share("share", false, "Sam"));
    const waiting = thread("waiting", null, {}, 1);
    const sideChat = thread("side-chat", share("side", true, null), {
      parentThreadId: plain.id,
      relationshipToParent: "fork",
      sideChat: true,
    });
    const all = [plain, shared, waiting];
    for (const action of ["archive", "delete"] as const) {
      expect(guestAccessLoss(action, [plain], all)).toBeNull();
      expect(guestAccessLoss(action, [shared], all)).not.toBeNull();
      expect(guestAccessLoss(action, [plain, shared], all)).not.toBeNull();
      expect(guestAccessLoss(action, [waiting], all)).not.toBeNull();
      expect(guestAccessLoss(action, [plain], [...all, sideChat])).not.toBeNull();
    }
    vi.advanceTimersByTime(HOUR);
    expect(guestAccessLoss("archive", [shared], all)).toBeNull();
  });
});
