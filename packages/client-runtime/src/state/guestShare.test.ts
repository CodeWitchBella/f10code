import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest } from "./guestShare.ts";

describe("canShareWithGuest", () => {
  it("requires permission and the beta", () => {
    const enabled = { settings: { guestSharingEnabled: true } };
    expect(canShareWithGuest(true, enabled)).toBe(true);
    expect(canShareWithGuest(false, enabled)).toBe(false);
    expect(canShareWithGuest(true, undefined)).toBe(false);
    expect(canShareWithGuest(true, { settings: { guestSharingEnabled: false } })).toBe(false);
  });
});
