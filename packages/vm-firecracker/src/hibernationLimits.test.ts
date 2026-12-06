import { assert, describe, it } from "@effect/vitest";

import {
  expiredHibernations,
  planHibernationRoom,
  type HibernationUsage,
} from "./hibernationLimits.ts";

const GIB = 1024 ** 3;
const DAY = 86_400_000;
const NOW = 100 * DAY;
const SELF = "self";

const usage = (
  directory: string,
  allocated: number,
  hibernatedAt: number | undefined,
  droppable = true,
): HibernationUsage => ({ directory, allocated: allocated * GIB, hibernatedAt, droppable });

const plan = (usages: ReadonlyArray<HibernationUsage>, freeGib = 100, memoryGib = 4) => {
  const result = planHibernationRoom({
    usages,
    directory: SELF,
    memoryBytes: memoryGib * GIB,
    freeBytes: freeGib * GIB,
  });
  return { evict: result.evict.map((entry) => entry.directory), fits: result.fits };
};

describe("hibernationLimits", () => {
  it("expires snapshots older than 7 days and leftovers, never what can't be dropped", () => {
    const expired = expiredHibernations(
      [
        usage("old", 1, NOW - 8 * DAY),
        usage("recent", 1, NOW - 6 * DAY),
        usage("old-running", 1, NOW - 8 * DAY, false),
        usage("leftover", 1, undefined),
        usage("leftover-running", 1, undefined, false),
      ],
      NOW,
    );
    assert.deepStrictEqual(
      expired.map((entry) => entry.directory),
      ["old", "leftover"],
    );
  });

  it("drops nothing when the snapshot fits", () => {
    assert.deepStrictEqual(plan([usage("a", 10, NOW - DAY), usage(SELF, 3, undefined, false)]), {
      evict: [],
      fits: true,
    });
  });

  it("drops the oldest hibernated VMs until the total stays under the cap", () => {
    const usages = [
      usage("newest", 10, NOW - DAY),
      usage("oldest", 10, NOW - 3 * DAY),
      usage("middle", 10, NOW - 2 * DAY),
    ];
    // 30 GiB + 4 GiB is over 32 GiB; one 10 GiB snapshot is enough.
    assert.deepStrictEqual(plan(usages), { evict: ["oldest"], fits: true });
  });

  it("counts what can't be dropped but never drops it", () => {
    const usages = [
      usage("running", 20, undefined, false),
      usage("old", 5, NOW - 3 * DAY),
      usage("new", 5, NOW - DAY),
    ];
    assert.deepStrictEqual(plan(usages, 100, 10), { evict: ["old", "new"], fits: true });
    assert.deepStrictEqual(plan(usages, 100, 13), { evict: ["old", "new"], fits: false });
  });

  it("counts its own file within the cap's worst case, but needs the full memory size free", () => {
    const usages = [usage(SELF, 3, undefined, false), usage("other", 28, NOW - DAY)];
    // Cap: 28 + 4 fits. Free: 4 + 2 GiB needed, whatever its own file holds.
    assert.deepStrictEqual(plan(usages, 6), { evict: [], fits: true });
    assert.deepStrictEqual(plan(usages, 5), { evict: ["other"], fits: true });
  });

  it("drops the oldest until the disk has the memory size plus a margin free", () => {
    const usages = [usage("old", 1, NOW - 2 * DAY), usage("new", 2, NOW - DAY)];
    assert.deepStrictEqual(plan(usages, 5.5), { evict: ["old"], fits: true });
    assert.deepStrictEqual(plan(usages, 3), { evict: ["old", "new"], fits: true });
    assert.deepStrictEqual(plan(usages, 2), { evict: ["old", "new"], fits: false });
  });

  it("drops leftovers that can't be restored first", () => {
    const usages = [usage("hibernated", 1, NOW - DAY), usage("leftover", 1, undefined)];
    assert.deepStrictEqual(plan(usages, 5), { evict: ["leftover"], fits: true });
  });
});
