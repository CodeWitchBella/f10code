import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest, guestShareView } from "./guestShare.ts";

describe("canShareWithGuest", () => {
  it("requires permission and the beta", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
  });
});

describe("guestShareView", () => {
  const expiresAt = "2026-12-29T12:00:00.000Z";
  const before = Date.parse(expiresAt) - 1;
  const view = (linkOpen: boolean, guestName: string | null, now = before) => {
    const { status, actions } = guestShareView({ linkOpen, guestName, expiresAt }, now)!;
    return [status, ...actions];
  };

  it("offers only what still ends something", () => {
    expect(view(true, null)).toEqual(["open", "revoke-guest-link"]);
    expect(view(true, "Sam")).toEqual(["joined", "revoke-guest-link", "remove-guest"]);
    expect(view(false, "Sam")).toEqual(["joined", "remove-guest"]);
    // Someone joined and has no name yet: the server drops a closed link that nobody used.
    expect(view(false, null)).toEqual(["joined", "remove-guest"]);
    expect(view(true, "Sam", before + 1)).toEqual(["ended", "clear-guest"]);
  });
});
