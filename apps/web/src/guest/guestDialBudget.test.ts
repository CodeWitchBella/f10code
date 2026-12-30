import { describe, expect, it } from "vite-plus/test";

import { nextGuestDialAt } from "./guestDialBudget";

const NOW = 1_800_000_000_000;
const SECOND = 1_000;
const MINUTE = 60 * SECOND;

describe("nextGuestDialAt", () => {
  // What the gateway answers: a burst of 4, one per 2 minutes after that, 40 a day.
  it.each([
    ["the first dial", [], 0],
    ["three at once leave one", [0, 0, 0], 0],
    ["four at once wait out one refill", [0, 0, 0, 0], 2 * MINUTE + 5 * SECOND],
    ["a refill is spent by the next dial", [-3, -3, -3, -3, -1].map((m) => m * MINUTE), 65_000],
    [
      "the day's last dial waits for the first one's day to end",
      dayOf(40),
      2 * 60 * MINUTE + 5_000,
    ],
    ["dials of the day before don't count", [-1441, -1441, -1441, -1441].map((m) => m * MINUTE), 0],
  ])("%s", (_case, dials, wait) => {
    expect(
      nextGuestDialAt(
        dials.map((at) => NOW + at),
        NOW,
      ) - NOW,
    ).toBe(wait);
  });
});

/** `count` dials, half an hour apart, the first 22 hours ago. */
function dayOf(count: number) {
  return Array.from({ length: count }, (_, index) => (index * 30 - 22 * 60) * MINUTE);
}
