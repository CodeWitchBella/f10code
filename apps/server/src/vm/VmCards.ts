/**
 * Cards that code in a VM puts before the user, of whatever kind. Any process in the guest can ask, as
 * any of the VM's threads and at any rate, so the limits count here for all kinds together: one open
 * card for a VM, a few an hour for the agents of a VM tree, and no asking again after a no.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { VmId } from "@t3tools/contracts/vm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { VmTree } from "./VmMembers.ts";

/** Cards that the agents of a VM, and of those made for their tasks, may open together. */
export const VM_CARDS_PER_WINDOW = 5;
export const VM_CARD_WINDOW = Duration.hours(1);

export class VmCardRefusedError extends Schema.TaggedError<VmCardRefusedError>()(
  "VmCardRefusedError",
  { reason: Schema.Literals(["open", "rate"]) },
) {
  override get message(): string {
    return this.reason === "open"
      ? "This VM already waits for the user's answer."
      : `This VM's agents and their tasks asked ${VM_CARDS_PER_WINDOW} times within the last hour.`;
  }
}

export class VmCards extends Context.Service<
  VmCards,
  {
    /** Takes the VM's place for one card. In one step, so calls sent at once can't all pass. */
    readonly take: (vm: {
      readonly vmId: VmId;
      readonly root: VmId;
    }) => Effect.Effect<void, VmCardRefusedError>;
    readonly release: (vmId: VmId) => Effect.Effect<void>;
    /** By the tree, like the rate: an agent can start a task in a new VM and have it ask. */
    readonly decline: (root: VmId, topic: string) => Effect.Effect<void>;
    /**
     * Whether the user declined this, and didn't write in any of the tree's threads since. After
     * `lapses` it no longer counts.
     */
    readonly stillDeclined: (
      tree: VmTree,
      topic: string,
      lapses?: Duration.Duration,
    ) => Effect.Effect<
      boolean,
      Effect.Error<ReturnType<ProjectionStore.ProjectionStoreV2["Service"]["getThreadShell"]>>,
      ProjectionStore.ProjectionStoreV2
    >;
  }
>()("t3/vm/VmCards") {}

export const layer = Layer.sync(VmCards, () => {
  // Kept only here: a restart closes the open cards, and no guest can cause one.
  const open = new Set<VmId>();
  const opened = new Map<VmId, ReadonlyArray<number>>();
  const declined = new Map<string, number>();
  const keyOf = (root: VmId, topic: string) => `${root}\u0000${topic}`;
  return VmCards.of({
    take: Effect.fn("VmCards.take")(function* ({ vmId, root }) {
      if (open.has(vmId)) return yield* new VmCardRefusedError({ reason: "open" });
      const now = yield* Clock.currentTimeMillis;
      const recent = (opened.get(root) ?? []).filter(
        (at) => at > now - Duration.toMillis(VM_CARD_WINDOW),
      );
      if (recent.length >= VM_CARDS_PER_WINDOW) {
        return yield* new VmCardRefusedError({ reason: "rate" });
      }
      opened.set(root, [...recent, now]);
      open.add(vmId);
    }),
    release: Effect.fn("VmCards.release")((vmId) => Effect.sync(() => void open.delete(vmId))),
    decline: Effect.fn("VmCards.decline")(function* (root, topic) {
      declined.set(keyOf(root, topic), yield* Clock.currentTimeMillis);
    }),
    stillDeclined: Effect.fn("VmCards.stillDeclined")(function* ({ root, threads }, topic, lapses) {
      const key = keyOf(root, topic);
      const at = declined.get(key);
      if (at === undefined) return false;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const shells = yield* Effect.forEach(threads.keys(), (id: ThreadId) =>
        projections.getThreadShell(id),
      );
      const wrote = shells.some(
        (shell) =>
          shell?.latestUserAuthoredMessageAt != null &&
          DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt) > at,
      );
      const lapsed =
        lapses !== undefined && at <= (yield* Clock.currentTimeMillis) - Duration.toMillis(lapses);
      if (!wrote && !lapsed) return true;
      declined.delete(key);
      return false;
    }),
  });
});
