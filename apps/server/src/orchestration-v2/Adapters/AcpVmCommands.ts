/**
 * The background commands of a session whose agent is in a login VM, as T3 Code's other parts know
 * such work: the thread lists them, Stop ends them, and their end starts a turn. ACP has no word for
 * them, since T3 Code's own tools started them.
 */
import type { OrchestrationV2ProviderThread } from "@t3tools/contracts/orchestrationV2";
import type { VmId } from "@t3tools/contracts/vm";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  isVmCommandTask,
  makeVmBackgroundCommands,
  type VmCommandWakes,
} from "../../vm/VmBackgroundCommands.ts";

/** The session manager's own. */
const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;

type Runtime = ProviderAdapter.ProviderAdapterSessionRuntime;

/** `runtime` with some of its parts replaced. Some of them are getters, which a spread would read only now. */
export const overrideRuntime = (runtime: Runtime, parts: Partial<Runtime>): Runtime =>
  Object.defineProperties({} as Runtime, {
    ...Object.getOwnPropertyDescriptors(runtime),
    ...Object.getOwnPropertyDescriptors(parts),
  });

/** For as long as the session's scope, whose end ends the commands. */
export const makeAcpVmCommands = Effect.fn("AcpVm.makeCommands")(function* ({
  driver,
  input: { threadId },
  vmId,
  wakes,
  continuationRequests,
  wakeEnded,
  serverStops,
}: {
  readonly driver: Runtime["driver"];
  readonly input: Pick<ProviderAdapter.ProviderAdapterOpenSessionInput, "threadId">;
  readonly vmId: VmId;
  readonly wakes: VmCommandWakes;
  readonly continuationRequests: {
    readonly offer: (request: ProviderContinuationRequest) => Effect.Effect<void>;
  };
} & Pick<Parameters<typeof makeVmBackgroundCommands>[0], "wakeEnded" | "serverStops">) {
  const vms = yield* VmRuntime;
  const changes = yield* Queue.unbounded<"changed">();
  /** The thread's own, without those of its subagents. */
  let root: OrchestrationV2ProviderThread | undefined;
  const isRoot = (thread: OrchestrationV2ProviderThread) =>
    thread.appThreadId === threadId && thread.ownerNodeId === null;

  const scope = yield* Effect.scope;
  const idleSeconds = yield* Effect.orDie(
    Config.option(Config.Number("T3CODE_PROVIDER_SESSION_IDLE_TIMEOUT_SECONDS")),
  );
  let resting: Fiber.Fiber<void> | undefined;

  const commands = yield* makeVmBackgroundCommands({
    threadId,
    wakeEnded,
    serverStops,
    wakes,
    offer: (wake) =>
      root === undefined
        ? Effect.void
        : continuationRequests.offer({
            ...wake,
            threadId,
            providerThreadId: root.id,
            driver,
            delivery: "message_text",
          }),
    changed: Effect.asVoid(Queue.offer(changes, "changed")),
    vmFailed: vms.state(vmId).pipe(
      Stream.filter(({ status }) => status !== "stopping"),
      Stream.runHead,
      Effect.map((state) => Option.isSome(state) && state.value.failure !== undefined),
      Effect.timeoutOrElse({ duration: "30 seconds", orElse: () => Effect.succeed(false) }),
    ),
  });

  const withTasks = (thread: OrchestrationV2ProviderThread) => {
    const others = (thread.pendingBackgroundTasks ?? []).filter((task) => !isVmCommandTask(task));
    return {
      ...thread,
      pendingBackgroundTasks: [...others, ...commands.tasks()],
      // Reading adds it where it is missing, and the release of a session only clears the list of a
      // thread that reads as it was written.
      goal: thread.goal ?? null,
    };
  };
  /**
   * Lets the agent rest while its commands run. The session manager, which does that for all others,
   * keeps a session with background work as it is, as that ends with the process elsewhere.
   */
  const restLater = Effect.fnUntraced(function* (runtime: Runtime) {
    if (resting !== undefined) yield* Fiber.interrupt(resting);
    const idle = Option.match(idleSeconds, {
      onNone: () => Duration.millis(runtime.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS),
      onSome: Duration.seconds,
    });
    resting = yield* Effect.gen(function* () {
      if (commands.inTurn() || !commands.isRunning()) return true;
      if (yield* runtime.hasPendingBackgroundWork ?? Effect.succeed(false)) return false;
      if (!commands.inTurn()) yield* runtime.sleep ?? Effect.void;
      return true;
    }).pipe(
      Effect.delay(idle),
      Effect.repeat({ until: (done) => done }),
      Effect.catchCause((cause) =>
        Effect.logWarning("An agent with background commands could not rest", { threadId, cause }),
      ),
      Effect.asVoid,
      Effect.forkIn(scope),
    );
  });
  const shown = Effect.fnUntraced(function* (
    runtime: Runtime,
    event: ProviderAdapter.ProviderAdapterEvent | "changed",
  ): Effect.fn.Return<ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>> {
    if (event === "changed") {
      if (root === undefined) return [];
      const status = root.status === "active" && !commands.inTurn() ? "idle" : root.status;
      const providerThread = { ...withTasks(root), status, updatedAt: yield* DateTime.now };
      return [{ type: "provider_thread.updated", driver, providerThread }];
    }
    if (event.type === "provider_thread.updated" && isRoot(event.providerThread)) {
      root = event.providerThread;
      return [{ ...event, providerThread: withTasks(root) }];
    }
    if (event.type === "turn.terminal" && event.providerThreadId === root?.id) {
      yield* commands.turnEnds(event.runOrdinal);
      yield* restLater(runtime);
    }
    return [event];
  });

  return {
    commands,
    listIn: (runtime: Runtime): Runtime =>
      overrideRuntime(runtime, {
        events: runtime.events.pipe(
          Stream.merge(Stream.fromQueue(changes), { haltStrategy: "left" }),
          Stream.mapEffect((event) => shown(runtime, event)),
          Stream.flattenIterable,
        ),
        // They end with the session, so nothing may end it unasked while they run.
        backgroundTasksEndWithProcess: true,
        hasPendingBackgroundWork: Effect.suspend(() =>
          commands.isRunning()
            ? Effect.succeed(true)
            : (runtime.hasPendingBackgroundWork ?? Effect.succeed(false)),
        ),
        hasRunningDetachedCommand: Effect.suspend(() =>
          commands.isRunning()
            ? Effect.succeed(true)
            : (runtime.hasRunningDetachedCommand ?? Effect.succeed(false)),
        ),
        hasPendingBackgroundWorkForThread: (thread, options) =>
          commands.isRunning() && isRoot(thread)
            ? Effect.succeed(true)
            : (runtime.hasPendingBackgroundWorkForThread?.(thread, options) ??
              Effect.succeed(false)),
        startTurn: (turn) => {
          const { createdBy, scheduledTaskId, messageId } = turn.message;
          const byUser = createdBy === "user" && scheduledTaskId === undefined;
          return (byUser ? commands.userWrote : Effect.void).pipe(
            Effect.andThen(commands.turnStarts({ runOrdinal: turn.runOrdinal, messageId })),
            Effect.andThen(runtime.startTurn(turn)),
            Effect.onError(() => commands.turnEnds(turn.runOrdinal)),
          );
        },
        steerTurn: (turn) =>
          (turn.message.createdBy === "user" ? commands.userWrote : Effect.void).pipe(
            Effect.andThen(runtime.steerTurn(turn)),
          ),
        interruptTurn: (turn) =>
          (turn.requestRuntimeRestart === true ? commands.stopAll : Effect.void).pipe(
            Effect.andThen(runtime.interruptTurn(turn)),
          ),
      }),
  };
});
