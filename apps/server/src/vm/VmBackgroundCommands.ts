/**
 * The commands that an agent in a login VM left running in its thread's VM. They belong to the thread's
 * session, not to the agent's process, which ends when the thread rests. Each holds the thread's VM
 * awake, and its end wakes the thread once, unless the agent learned of it during a turn.
 */
import { MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts/orchestrationV2";
import {
  type BackgroundWorkReport,
  backgroundWorkNotification,
} from "@t3tools/provider-core/server/notification";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import type {
  VmCommand,
  VmError,
  VmHandle,
  VmPersistentProcess,
} from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";

import { VM_WATCH_WAKE_LIMIT } from "./vmPullRequestWatch.ts";

/** As upstream's `maxIdlePinMs`: then the VM may hibernate, and its commands pause until it wakes. */
export const VmCommandHold = Context.Reference<Duration.Duration>("t3/vm/VmCommandHold", {
  defaultValue: () => Duration.hours(4),
});
/** Commands that end within this of each other are one wake. */
const TOGETHER = "1 second";
/** Each holds a connection to the guest and a line in the thread. */
const MAX_RUNNING = 32;
const MAX_LABEL = 500;
/** Ends that are kept to be told. A command that ends at once can be started without end. */
const MAX_UNTOLD = 32;
/** As the agent knows them, since a restart's note names a task by its id. */
const COMMAND_ID = /^[0-9a-f]{8}$/u;

/** How often commands woke each thread since its user last wrote. */
export type VmCommandWakes = Map<ThreadId, number>;

interface Running {
  readonly id: string;
  readonly label: string;
  readonly process: VmPersistentProcess;
  readonly scope: Scope.Closeable;
}
interface Ended {
  readonly id: string;
  readonly report: BackgroundWorkReport & { readonly kind: "command" };
  readonly how: string;
  /** False for what the user stopped: the agent is told with its next message. */
  readonly wakes: boolean;
}
/** What the agent was told in this turn, until it is known to have it. */
interface Telling {
  readonly ended: ReadonlyArray<Ended>;
  readonly by: "prompt" | "tool";
}
/** A place for a command that is starting, which Stop can take away. */
interface Start {
  stopped: boolean;
}
interface OfferedWake {
  readonly messageId: MessageId;
  readonly ended: ReadonlyArray<Ended>;
  state: "offered" | "dispatched" | "dropped";
}
type Wake = Pick<
  ProviderContinuationRequest,
  | "detail"
  | "messageId"
  | "notification"
  | "dispatchIfCurrent"
  | "clearIfCurrent"
  | "onRunEndedWithoutStarting"
>;

const taskOf = ({ id, label }: Running): OrchestrationV2PendingBackgroundTask => ({
  taskId: id,
  kind: "command",
  description: label,
});
export const isVmCommandTask = ({ taskId }: OrchestrationV2PendingBackgroundTask) =>
  COMMAND_ID.test(taskId);

const cancelled = ({ id, label }: Running, how: string, wakes: boolean): Ended => ({
  id,
  report: { kind: "command", label, outcome: "cancelled" },
  how,
  wakes,
});

/** What the agent reads starts so, after a tool's own answer too. */
export const VM_COMMANDS_ENDED = "These background commands are no longer running:";
const textOf = (ended: ReadonlyArray<Ended>) =>
  [
    VM_COMMANDS_ENDED,
    ...ended.map(({ id, how, report }) => `- ${id} ${how}: ${JSON.stringify(report.label)}`),
    "Read their output with shell_output.",
  ].join("\n");
const LAST_WAKE = `T3 Code doesn't wake you again for background commands until the user writes: it did so ${VM_WATCH_WAKE_LIMIT} times since they last wrote, the most allowed. Finish what you can now, then tell the user where the work stands.`;

export const makeVmBackgroundCommands = Effect.fn("VmBackgroundCommands.make")(function* (options: {
  readonly threadId: ThreadId;
  readonly wakes: VmCommandWakes;
  readonly offer: (wake: Wake) => Effect.Effect<void>;
  /** The list of running commands changed. */
  readonly changed: Effect.Effect<void>;
  /** Whether the thread's VM, which is gone, stopped by itself and not for its user. */
  readonly vmFailed: Effect.Effect<boolean>;
  /** Whether the run that a wake's message began is over. False while it is queued. */
  readonly wakeEnded: (messageId: MessageId) => Effect.Effect<boolean>;
  /** The server is stopping: what ends now is left in the list, for the note about the restart. */
  readonly serverStops: () => boolean;
}) {
  const owner = yield* Effect.scope;
  const hold = yield* VmCommandHold;
  const running = new Map<string, Running>();
  const starting = new Set<Start>();
  let untold: ReadonlyArray<Ended> = [];
  let telling: ReadonlyArray<Telling> = [];
  let stoppedByUser = false;
  let turn: number | undefined;
  let wake: OfferedWake | undefined;
  let wakingSoon = false;
  let holding: Fiber.Fiber<void> | undefined;

  const tell = (ended: ReadonlyArray<Ended>) => {
    untold = [...untold, ...ended].slice(-MAX_UNTOLD);
  };
  const wakeCount = () => options.wakes.get(options.threadId) ?? 0;

  const letSleep = Effect.suspend(() =>
    Effect.forEach([...running.values()], ({ process }) => process.idle, { discard: true }),
  );
  /** Holds the VM without end during a turn, and for `hold` after it. */
  const restartHold = Effect.gen(function* () {
    const before = holding;
    holding = undefined;
    if (before !== undefined) yield* Fiber.interrupt(before);
    if (turn !== undefined || running.size === 0) return;
    holding = yield* letSleep.pipe(Effect.delay(hold), Effect.forkIn(owner));
  });

  /** Nobody started the turn: the thread is archived, or its user cancelled it. */
  const release = (offered: OfferedWake) =>
    Effect.suspend(() => {
      if (wake !== offered) return Effect.void;
      wake = undefined;
      tell(offered.ended.map((ended) => ({ ...ended, wakes: false })));
      return wakeSoon;
    });

  /** Tells it again with the next turn, and wakes nobody for it: that turn may fail the same way. */
  const tellAgain = (lost: ReadonlyArray<Ended>) => {
    untold = [...lost.map((ended) => ({ ...ended, wakes: false })), ...untold];
  };

  /** A wake whose run was stopped before its turn would otherwise hold back all others. */
  const freeWake = Effect.gen(function* () {
    const before = wake;
    if (before?.state !== "dispatched" || !(yield* options.wakeEnded(before.messageId))) return;
    if (wake !== before) return;
    wake = undefined;
    tellAgain(before.ended);
  });

  const hasNews = () =>
    turn === undefined && wakeCount() < VM_WATCH_WAKE_LIMIT && untold.some(({ wakes }) => wakes);

  const offerWake = Effect.gen(function* () {
    wakingSoon = false;
    yield* freeWake;
    if (wake !== undefined || !hasNews()) return;
    const messageId = MessageId.make(`vm-command:${yield* randomUuidV4}`);
    const offered: OfferedWake = { messageId, ended: untold, state: "offered" };
    untold = [];
    wake = offered;
    options.wakes.set(options.threadId, wakeCount() + 1);
    const text = textOf(offered.ended);
    const notification = backgroundWorkNotification(offered.ended.map(({ report }) => report));
    yield* options.offer({
      detail: wakeCount() < VM_WATCH_WAKE_LIMIT ? text : `${text}\n\n${LAST_WAKE}`,
      messageId,
      ...(notification === null ? {} : { notification }),
      dispatchIfCurrent: (dispatch) =>
        Effect.suspend(() => {
          if (offered.state === "dropped") return Effect.succeedNone;
          offered.state = "dispatched";
          return Effect.asSome(dispatch);
        }),
      clearIfCurrent: () => release(offered),
      onRunEndedWithoutStarting: () => release(offered),
    });
  });
  const wakeSoon: Effect.Effect<void> = Effect.suspend(() => {
    if (wakingSoon || !hasNews()) return Effect.void;
    wakingSoon = true;
    return offerWake.pipe(Effect.delay(TOGETHER), Effect.forkIn(owner), Effect.asVoid);
  });

  const howItEnded = Effect.fnUntraced(function* (command: Running) {
    const exit = yield* command.process.exit.pipe(
      Effect.orElseSucceed(() => ({ code: 255, signal: undefined, lost: true })),
    );
    if (exit.lost === true) {
      return cancelled(command, "ended with its VM, which stopped", yield* options.vmFailed);
    }
    if (exit.signal !== undefined) return cancelled(command, "was stopped", true);
    return {
      id: command.id,
      report: {
        kind: "command",
        label: command.label,
        outcome: exit.code === 0 ? "completed" : "failed",
        exitCode: exit.code,
      },
      how: `ended with exit code ${exit.code}`,
      wakes: true,
    } satisfies Ended;
  });
  const watch = Effect.fnUntraced(function* (command: Running) {
    const ended = yield* howItEnded(command);
    if (options.serverStops()) return;
    if (running.get(command.id) !== command) return;
    running.delete(command.id);
    tell([ended]);
    yield* options.changed;
    yield* wakeSoon;
    yield* Scope.close(command.scope, Exit.void);
  });

  // Its guest can take seconds to answer, and nobody has to wait for that.
  const kill = ({ process, scope }: Running) =>
    Effect.ignore(process.kill()).pipe(
      Effect.andThen(Scope.close(scope, Exit.void)),
      Effect.forkIn(owner),
    );
  const end = Effect.fnUntraced(function* (commands: ReadonlyArray<Running>) {
    if (commands.length === 0) return;
    for (const { id } of commands) running.delete(id);
    yield* options.changed;
    yield* Effect.forEach(commands, kill, { discard: true });
  });

  return {
    /** For as long as the scope, from before anything is done for the command. */
    reserve: Effect.acquireRelease(
      Effect.sync((): Start | "full" | "stopped" => {
        if (stoppedByUser) return "stopped";
        if (running.size + starting.size >= MAX_RUNNING) return "full";
        const start = { stopped: false };
        starting.add(start);
        return start;
      }),
      (start) => Effect.sync(() => void (typeof start === "object" && starting.delete(start))),
    ),
    isRunning: () => running.size > 0,
    inTurn: () => turn !== undefined,
    tasks: () => [...running.values()].map(taskOf),

    /** Undefined when its user stopped the thread meanwhile. */
    start: Effect.fn("VmBackgroundCommands.start")(
      (
        handle: VmHandle,
        command: { readonly id: string; readonly label: string; readonly input: VmCommand },
        start: Start,
      ): Effect.Effect<VmPersistentProcess | undefined, VmError> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const scope = yield* Scope.fork(owner);
            const process = yield* restore(
              handle.spawnPersistent(command.input).pipe(Scope.provide(scope)),
            ).pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
            const started: Running = {
              id: command.id,
              label: command.label.trim().slice(0, MAX_LABEL).trim() || "(empty)",
              process,
              scope,
            };
            starting.delete(start);
            if (start.stopped) {
              yield* kill(started);
              return undefined;
            }
            running.set(command.id, started);
            yield* watch(started).pipe(Effect.forkIn(owner));
            yield* options.changed;
            yield* restartHold;
            return process;
          }),
        ),
    ),

    /** The agent was told that it ended, or ended it itself. */
    seen: (id: string) =>
      Effect.suspend(() => {
        const others = (ended: Ended) => ended.id !== id;
        untold = untold.filter(others);
        telling = telling.map((each) => ({ ...each, ended: each.ended.filter(others) }));
        const command = running.get(id);
        return command === undefined ? Effect.void : end([command]);
      }),

    /** What the agent wasn't told yet, to tell it now. */
    news: (by: Telling["by"]) =>
      Effect.sync(() => {
        if (untold.length === 0) return undefined;
        const text = textOf(untold);
        telling = [...telling, { ended: untold, by }];
        untold = [];
        return text;
      }),

    /** The agent answered its prompt, so it has what came with it. A Stop can have cut off a tool's answer. */
    answered: ({ cancelled }: { readonly cancelled: boolean }) =>
      Effect.sync(() => {
        telling = cancelled ? telling.filter(({ by }) => by === "tool") : [];
      }),

    userWrote: Effect.sync(() => void options.wakes.delete(options.threadId)),

    turnStarts: Effect.fnUntraced(function* (input: {
      readonly runOrdinal: number;
      readonly messageId: MessageId;
    }) {
      turn = input.runOrdinal;
      stoppedByUser = false;
      tellAgain(telling.flatMap(({ ended }) => ended));
      telling = [];
      if (wake?.messageId === input.messageId) {
        telling = [{ ended: wake.ended, by: "prompt" }];
        wake = undefined;
      } else if (wake?.state === "offered") {
        // This turn tells of them instead.
        wake.state = "dropped";
        options.wakes.set(options.threadId, Math.max(0, wakeCount() - 1));
        untold = [...wake.ended, ...untold];
        wake = undefined;
      } else {
        yield* freeWake;
      }
      yield* restartHold;
      // Those that paused go on, and hold the VM again.
      yield* Effect.forEach([...running.values()], ({ process }) => Effect.ignore(process.wake), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.forkIn(owner));
    }),
    turnEnds: Effect.fnUntraced(function* (runOrdinal: number) {
      if (turn !== runOrdinal) return;
      turn = undefined;
      tellAgain(telling.flatMap(({ ended }) => ended));
      telling = [];
      yield* restartHold;
      yield* wakeSoon;
    }),

    /** The user stopped the thread: its commands end, and nothing that ended wakes it any more. */
    stopAll: Effect.suspend(() => {
      // Until the next turn, as the agent goes on until it hears of the Stop.
      stoppedByUser = true;
      for (const start of starting) start.stopped = true;
      const stopped = [...running.values()];
      const offered = wake?.state === "offered" ? wake : undefined;
      if (offered !== undefined) {
        offered.state = "dropped";
        wake = undefined;
      }
      tell(stopped.map((command) => cancelled(command, "was stopped by the user", false)));
      untold = [...(offered?.ended ?? []), ...untold].map((ended) => ({
        ...ended,
        wakes: false,
      }));
      return end(stopped);
    }),
  };
});

export type VmBackgroundCommands = Effect.Success<ReturnType<typeof makeVmBackgroundCommands>>;
