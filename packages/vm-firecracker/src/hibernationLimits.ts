/**
 * Hibernation's disk limits: snapshots expire after 7 days, all hibernation directories together
 * stay under 32 GiB, and a snapshot is only written with the VM's memory size plus a margin free
 * on the disk, which usually holds T3 Code's database too. The oldest go first.
 */
import * as Duration from "effect/Duration";

const GIB = 1024 ** 3;
const MAX_AGE = Duration.toMillis(Duration.days(7));
const TOTAL_CAP = 32 * GIB;
const FREE_MARGIN = 2 * GIB;

export interface HibernationUsage {
  /** The thread's directory name. */
  readonly directory: string;
  /** Allocated, not apparent, bytes: `memory` is sparse. */
  readonly allocated: number;
  /** Its `vmstate`'s mtime; undefined when it isn't restorable. */
  readonly hibernatedAt: number | undefined;
  /** False while its VM runs, when its lock is taken, or when its thread is unknown. */
  readonly droppable: boolean;
}

/** Snapshots older than 7 days, and files no snapshot needs any more. */
export const expiredHibernations = <Usage extends HibernationUsage>(
  usages: ReadonlyArray<Usage>,
  now: number,
) =>
  usages.filter(
    (usage) =>
      usage.droppable && (usage.hibernatedAt === undefined || now - usage.hibernatedAt > MAX_AGE),
  );

/**
 * What to drop before `directory`'s VM writes a snapshot of up to `memoryBytes` into its own
 * `memory`, oldest first, leftovers that can't be restored before any. A running VM's `memory`
 * is the base of its next diff, so it counts but is never dropped. Free space is checked for the
 * whole memory size: on btrfs, rewriting an existing file's extents still takes new space.
 */
export function planHibernationRoom<Usage extends HibernationUsage>(input: {
  readonly usages: ReadonlyArray<Usage>;
  readonly directory: string;
  readonly memoryBytes: number;
  readonly freeBytes: number;
}) {
  const others = input.usages.filter((usage) => usage.directory !== input.directory);
  let total = others.reduce((sum, usage) => sum + usage.allocated, 0);
  let free = input.freeBytes;
  const fits = () =>
    total + input.memoryBytes <= TOTAL_CAP && free >= input.memoryBytes + FREE_MARGIN;
  const candidates = others
    .filter((usage) => usage.droppable)
    .toSorted((left, right) => (left.hibernatedAt ?? 0) - (right.hibernatedAt ?? 0));
  const evict: Array<Usage> = [];
  for (const candidate of candidates) {
    if (fits()) break;
    evict.push(candidate);
    total -= candidate.allocated;
    free += candidate.allocated;
  }
  return { evict, fits: fits() };
}
