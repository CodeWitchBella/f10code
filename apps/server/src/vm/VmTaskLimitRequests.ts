/**
 * Asking the user, from inside a VM, to let its agents delegate more. Any process in the guest can ask,
 * so the limits a card shows are read here, only its wish and reason are the guest's, and the answer
 * is checked against what holds when it comes. It counts for the whole tree of VMs, as the limits do.
 */
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  threadVmId,
  type VmId,
  type VmRaisableTaskLimit,
  type VmTaskLimitWishes,
  type VmTaskRaise,
} from "@t3tools/contracts/vm";
import {
  type VmTaskLimitAnswerInput,
  VmTaskLimitRequestError,
} from "@t3tools/contracts/vmTaskLimitRequest";
import type { VmTaskLimits } from "@t3tools/shared/vmAccess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmCards from "./VmCards.ts";
import { vmIdOf, vmTreeOf } from "./VmMembers.ts";
import { VmTaskRaises, vmTaskLimitsNow } from "./VmTaskRaises.ts";

/** Whichever limit it was about: another wish would be the same question put differently. */
const TOPIC = "task-limits";
const LIMITS = ["running", "startsPerHour"] as const satisfies ReadonlyArray<VmRaisableTaskLimit>;

export class VmTaskLimitRefusedError extends Schema.TaggedError<VmTaskLimitRefusedError>()(
  "VmTaskLimitRefusedError",
  {
    reason: Schema.Literals(["open", "rate", "declined", "unavailable"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "open":
        return "Not asked: this VM already waits for the user's answer about another request. Ask again once that is answered.";
      case "rate":
        return `Not asked: this VM's agents and their tasks asked the user ${VmCards.VM_CARDS_PER_WINDOW} times within the last hour, the most allowed. Plan within the limits you have.`;
      case "declined":
        return "Not asked: the user declined a higher task limit, and hasn't written since. Plan within the limits you have.";
      case "unavailable":
        return "Not asked: T3 Code couldn't read this VM's task limits. Try again.";
    }
  }
}

type CardStatus = "allowed" | "declined" | "cancelled" | "timed_out";

export class VmTaskLimitRequests extends Context.Reference<{
  /**
   * Opens the card that `open` makes when the user has to allow more for what the VM's agent plans.
   * "already_allowed" without a card when it fits. With the limits that hold afterwards.
   */
  readonly ask: <E, R>(
    thread: OrchestrationV2AppThread,
    wishes: { readonly [limit in VmRaisableTaskLimit]?: number | undefined },
    open: (limits: VmTaskLimitWishes) => Effect.Effect<CardStatus, E, R>,
  ) => Effect.Effect<
    { readonly status: CardStatus | "already_allowed"; readonly limits: VmTaskLimits },
    E | VmTaskLimitRefusedError,
    R
  >;
  /** The user's answer, from someone who may change what VMs get. */
  readonly answer: (input: VmTaskLimitAnswerInput) => Effect.Effect<void, VmTaskLimitRequestError>;
}>("t3/vm/VmTaskLimitRequests", {
  // Fails closed, like the VM runtime.
  defaultValue: () => ({
    ask: () => Effect.fail(new VmTaskLimitRefusedError({ reason: "unavailable" })),
    answer: () => Effect.fail(new VmTaskLimitRequestError({ reason: "store_failed" })),
  }),
}) {}

type Card = Extract<OrchestrationV2TurnItem, { readonly type: "vm_task_limit_request" }>;

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const raises = yield* VmTaskRaises;
  const cards = yield* VmCards.VmCards;

  const limitsNow = (root: VmId, thread: OrchestrationV2AppThread) =>
    vmTaskLimitsNow(root, thread.projectId).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, settings),
      Effect.provideService(VmTaskRaises, raises),
    );
  const refuseUnread = Effect.mapError(
    (cause: unknown) => new VmTaskLimitRefusedError({ reason: "unavailable", cause }),
  );
  const failLoad = Effect.mapError(
    (cause: unknown) => new VmTaskLimitRequestError({ reason: "load_failed", cause }),
  );

  /** The card, while it waits for this answer and its agent works. */
  const pendingCard = Effect.fn("VmTaskLimitRequests.pendingCard")(function* ({
    threadId,
    turnItemId,
  }: VmTaskLimitAnswerInput) {
    const { thread, runs, turnItems } = yield* threads
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        turnItemTypes: ["vm_task_limit_request"],
        messageRoles: [],
      })
      .pipe(failLoad);
    const item = turnItems.find((candidate): candidate is Card => candidate.id === turnItemId);
    if (item === undefined || item.runId === null || item.nodeId === null) {
      return yield* new VmTaskLimitRequestError({ reason: "not_found" });
    }
    if (item.limitStatus !== "pending") {
      return yield* new VmTaskLimitRequestError({ reason: "already_answered" });
    }
    const run = runs.find((candidate) => candidate.id === item.runId);
    if (
      run === undefined ||
      ThreadManagement.isTerminalRunStatus(run.status) ||
      thread.deletedAt !== null
    ) {
      return yield* new VmTaskLimitRequestError({ reason: "agent_stopped" });
    }
    return { item, thread, runId: item.runId, nodeId: item.nodeId };
  });

  const raise = Effect.fn("VmTaskLimitRequests.raise")(function* (
    root: VmId,
    allowed: VmTaskRaise,
    use: Effect.Effect<void, VmTaskLimitRequestError>,
  ) {
    const before = yield* raises
      .update(root, (current) => ({ ...current, ...allowed }))
      .pipe(
        Effect.mapError((cause) => new VmTaskLimitRequestError({ reason: "store_failed", cause })),
      );
    // Only what this answer raised and nobody changed since.
    const takeBack = raises
      .update(root, (current) =>
        Object.fromEntries(
          LIMITS.flatMap((limit) => {
            const raisedHere = allowed[limit] !== undefined && current[limit] === allowed[limit];
            const value = raisedHere ? before[limit] : current[limit];
            return value === undefined ? [] : [[limit, value]];
          }),
        ),
      )
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not take back a VM's raised task limits.", { root, cause }),
        ),
      );
    yield* use.pipe(Effect.onError(() => takeBack));
  });

  // One at a time, so two answers to a card can't each raise something.
  const answerLock = yield* Semaphore.make(1);

  return {
    ask: Effect.fn("VmTaskLimitRequests.ask")(function* (thread, wishes, open) {
      const vmId = threadVmId(thread);
      const { tree, limits } = yield* Effect.gen(function* () {
        const tree = yield* vmTreeOf(vmId);
        return { tree, limits: yield* limitsNow(tree.root, thread) };
      }).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections), refuseUnread);
      const needed: VmTaskLimitWishes = Object.fromEntries(
        LIMITS.flatMap((limit) => {
          const requested = wishes[limit] ?? 0;
          return requested > limits[limit] ? [[limit, { current: limits[limit], requested }]] : [];
        }),
      );
      if (Object.keys(needed).length === 0) return { status: "already_allowed" as const, limits };
      const checkDeclined = Effect.gen(function* () {
        const declined = yield* cards
          .stillDeclined(tree, TOPIC)
          .pipe(
            Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
            refuseUnread,
          );
        if (declined) return yield* new VmTaskLimitRefusedError({ reason: "declined" });
      });
      yield* checkDeclined;
      const status = yield* Effect.acquireUseRelease(
        cards
          .take({ vmId, root: tree.root })
          .pipe(Effect.mapError(({ reason }) => new VmTaskLimitRefusedError({ reason }))),
        // Again: a call sent beside an open card can get here just after its no.
        () => checkDeclined.pipe(Effect.andThen(open(needed))),
        () => cards.release(vmId),
      );
      return { status, limits: yield* limitsNow(tree.root, thread).pipe(refuseUnread) };
    }),

    answer: Effect.fn("VmTaskLimitRequests.answer")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "orchestration_v2.thread_id": input.threadId,
        "vm_task_limit_request.answer": input.answer.type,
      });
      const { item, thread, runId, nodeId } = yield* pendingCard(input);
      const { root } = yield* vmIdOf(thread.id).pipe(
        Effect.flatMap(vmTreeOf),
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        failLoad,
      );
      const record = Effect.fnUntraced(function* (
        outcome:
          | { readonly limitStatus: "allowed"; readonly allowed: VmTaskRaise }
          | { readonly limitStatus: "declined" },
      ) {
        const { storedEvents } = yield* threads
          .dispatch({
            type: "vm_task_limit_request.record",
            commandId: CommandId.make(`vm-task-limit:${item.id}:${outcome.limitStatus}`),
            threadId: input.threadId,
            runId,
            nodeId,
            turnItemId: item.id,
            limits: item.limits,
            reason: item.reason,
            ...outcome,
          })
          .pipe(
            Effect.mapError(
              (cause) => new VmTaskLimitRequestError({ reason: "record_failed", cause }),
            ),
          );
        // The wait may have closed the card meanwhile.
        const recorded = storedEvents.some(
          ({ event }) =>
            event.type === "turn-item.updated" &&
            event.payload.type === "vm_task_limit_request" &&
            event.payload.limitStatus === outcome.limitStatus,
        );
        if (!recorded) return yield* new VmTaskLimitRequestError({ reason: "agent_stopped" });
      });
      const { answer } = input;
      if (answer.type === "decline") {
        // Not left to whoever asked: the guest can hang up before it hears of this.
        yield* cards.decline(root, TOPIC);
        return yield* record({ limitStatus: "declined" });
      }
      const now = yield* limitsNow(root, thread).pipe(failLoad);
      const allowed: VmTaskRaise = Object.fromEntries(
        LIMITS.flatMap((limit) => {
          const value = item.limits[limit] === undefined ? undefined : answer[limit];
          if (value === undefined) return [];
          return (value === "unlimited" ? Infinity : value) > now[limit] ? [[limit, value]] : [];
        }),
      );
      if (Object.keys(allowed).length === 0) {
        return yield* new VmTaskLimitRequestError({ reason: "not_raised" });
      }
      // The thread may have gone just before, and the last one of its tree with it.
      yield* raise(
        root,
        allowed,
        pendingCard(input).pipe(Effect.andThen(record({ limitStatus: "allowed", allowed }))),
      ).pipe(Effect.uninterruptible);
    }, answerLock.withPermits(1)),
  } satisfies Context.Service.Shape<typeof VmTaskLimitRequests>;
});

// Layers memoize by reference, so every kind of card counts in the same place.
export const layer = Layer.effect(VmTaskLimitRequests, make).pipe(Layer.provide(VmCards.layer));
