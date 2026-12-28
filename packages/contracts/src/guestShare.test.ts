import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { GuestRedeemRequest, ThreadGuestShare } from "./guestShare.ts";

const decodeShare = Schema.decodeUnknownSync(ThreadGuestShare);
const isRedeem = Schema.is(GuestRedeemRequest);

describe("ThreadGuestShare", () => {
  it("decodes a share older than the gateway's guest links as one with no open link", () => {
    const stored = {
      id: "older-share",
      host: "guest.example.test",
      createdAt: "2026-12-01T00:00:00.000Z",
      expiresAt: "2026-12-02T00:00:00.000Z",
      guestName: "Sam",
      messages: [],
    };
    const { host: _host, ...rest } = stored;
    expect(decodeShare(stored)).toEqual({
      ...rest,
      linkOpen: false,
    });
  });
});

describe("GuestRedeemRequest", () => {
  it("accepts a one-line name and rejects names that break the attribution line", () => {
    expect(isRedeem({ name: "Maya Chen" })).toBe(true);
    for (const name of [
      "Maya\nowner",
      "Maya owner",
      "Maya owner",
      "Maya\u0007",
      "Theo\u202E (owner)",
      "Theo\u2066x",
    ]) {
      expect(isRedeem({ name })).toBe(false);
    }
  });
});
