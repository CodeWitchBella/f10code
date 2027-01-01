import { assert, describe, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import type { VmExit, VmHandle, VmPersistentProcess } from "@t3tools/vm-firecracker/runtime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeVmBackgroundCommands } from "./VmBackgroundCommands.ts";
import { VM_WATCH_WAKE_LIMIT } from "./vmPullRequestWatch.ts";

const threadId = ThreadId.make("thread-background");
const unused = () => Effect.die("not used by background commands");

const setup = (vmFailed = false) =>
  Effect.gen(function* () {
    type Offer = Parameters<Parameters<typeof makeVmBackgroundCommands>[0]["offer"]>[0];
    const offers: Array<Offer> = [];
    const log: Array<string> = [];
    /** Messages of wakes whose run is over. */
    const over = new Set<MessageId>();
    const server = { stops: false };
    const commands = yield* makeVmBackgroundCommands({
      threadId,
      wakes: new Map(),
      offer: (wake) => Effect.sync(() => void offers.push(wake)),
      changed: Effect.void,
      vmFailed: Effect.succeed(vmFailed),
      wakeEnded: (messageId) => Effect.sync(() => over.has(messageId)),
      serverStops: () => server.stops,
    });
    let turns = 0;
    const start = Effect.fnUntraced(function* (
      id: string,
      meanwhile: Effect.Effect<void> = Effect.void,
    ) {
      const place = yield* commands.reserve;
      if (typeof place === "string") return yield* Effect.die(place);
      const ended = yield* Deferred.make<VmExit>();
      const process: VmPersistentProcess = {
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        exit: Deferred.await(ended),
        exitCode: Effect.map(Deferred.await(ended), ({ code }) => code),
        kill: () => Effect.sync(() => void log.push(`kill ${id}`)),
        wake: Effect.sync(() => log.push(`wake ${id}`) > 0),
        pid: Effect.undefined,
        stillRuns: Effect.succeed(true),
        idle: Effect.sync(() => void log.push(`idle ${id}`)),
      };
      const handle: VmHandle = {
        vmId: VmId.make(threadId),
        createdDisk: false,
        spawn: unused,
        spawnPersistent: () => Effect.as(meanwhile, process),
        exec: unused,
        openPty: unused,
        copyIn: unused,
        copyInDirectory: unused,
        pull: unused,
      };
      yield* commands.start(handle, { id, label: id, input: { command: ["x"] } }, place);
      return (exit: Partial<VmExit> = {}) =>
        Deferred.succeed(ended, { code: 0, signal: undefined, ...exit });
    }, Effect.scoped);
    const begin = (messageId = `message-${turns + 1}`) =>
      commands.turnStarts({ runOrdinal: ++turns, messageId: MessageId.make(messageId) });
    const end = Effect.suspend(() => commands.turnEnds(turns));
    /** As the thread's next turn, which the wake's message starts. */
    const dispatch = Effect.suspend(() => offers.at(-1)!.dispatchIfCurrent!(Effect.void));
    const settle = TestClock.adjust("2 seconds");
    return { commands, offers, log, over, server, start, begin, end, dispatch, settle };
  });

describe("VmBackgroundCommands", () => {
  it.effect("tells of each end once: in a turn, or with one wake for those that end together", () =>
    Effect.gen(function* () {
      const { commands, offers, start, begin, end, dispatch, settle } = yield* setup();
      yield* begin();
      const [a, b, c, d] = yield* Effect.all([start("a"), start("b"), start("c"), start("d")]);
      yield* a!();
      yield* settle;
      assert.include(yield* commands.news("prompt"), "- a ended with exit code 0");
      yield* b!();
      yield* commands.seen("b");
      yield* end;
      yield* settle;
      assert.lengthOf(offers, 0);

      yield* c!({ code: 2 });
      yield* d!();
      yield* settle;
      assert.lengthOf(offers, 1);
      assert.match(offers[0]!.detail!, /- c ended with exit code 2.*\n- d ended with exit code 0/);
      assert.isTrue(Option.isSome(yield* dispatch));
      yield* begin(offers[0]!.messageId);
      assert.isUndefined(yield* commands.news("prompt"));
      yield* end;
      yield* settle;
      assert.lengthOf(offers, 1);
      assert.isEmpty(commands.tasks());
    }),
  );

  it.effect(
    "takes back a wake when the user's message comes first, and wakes for no stopped one",
    () =>
      Effect.gen(function* () {
        const { commands, offers, log, start, begin, end, dispatch, settle } = yield* setup();
        yield* (yield* start("a"))();
        yield* settle;
        assert.lengthOf(offers, 1);
        yield* begin();
        assert.isTrue(Option.isNone(yield* dispatch));
        assert.include(yield* commands.news("prompt"), "- a ended");

        yield* start("b");
        yield* commands.stopAll;
        assert.isEmpty(commands.tasks());
        yield* end;
        yield* settle;
        assert.include(log, "kill b");
        assert.lengthOf(offers, 1);
        yield* begin();
        assert.include(yield* commands.news("prompt"), "- b was stopped by the user");
      }),
  );

  it.effect(
    "wakes again after a wake that was stopped before its turn, but not beside a queued one",
    () =>
      Effect.gen(function* () {
        const { commands, offers, over, start, begin, end, dispatch, settle } = yield* setup();
        yield* (yield* start("a"))();
        yield* settle;
        yield* dispatch;

        // The user's turn goes first, and the wake waits behind it.
        yield* begin();
        assert.isUndefined(yield* commands.news("prompt"));
        yield* end;
        yield* (yield* start("b"))();
        yield* settle;
        assert.lengthOf(offers, 1);

        over.add(offers[0]!.messageId!);
        yield* (yield* start("c"))();
        yield* settle;
        assert.lengthOf(offers, 2);
        for (const id of ["a", "b", "c"]) assert.include(offers[1]!.detail!, `- ${id} ended`);
      }),
  );

  it.effect("ends a command that is starting as its user stops the thread", () =>
    Effect.gen(function* () {
      const { commands, log, start, begin } = yield* setup();
      yield* begin();
      yield* start("a", commands.stopAll);
      yield* TestClock.adjust("1 second");
      assert.isEmpty(commands.tasks());
      assert.deepEqual(log, ["kill a"]);
      // The agent goes on until it hears of the Stop.
      assert.equal(yield* commands.reserve, "stopped");
      yield* begin();
      yield* start("b");
      assert.lengthOf(commands.tasks(), 1);
    }),
  );

  it.effect(
    "leaves what ends with the server in the list, which the note about the restart reads",
    () =>
      Effect.gen(function* () {
        const { commands, offers, server, start, settle } = yield* setup();
        const end = yield* start("a");
        server.stops = true;
        yield* end({ code: 255, signal: undefined, lost: true });
        yield* settle;
        assert.lengthOf(commands.tasks(), 1);
        assert.isEmpty(offers);
      }),
  );

  it.effect("tells an end again that the agent may not have heard of", () =>
    Effect.gen(function* () {
      const { commands, offers, start, begin, end, dispatch, settle } = yield* setup();
      yield* (yield* start("a"))();
      yield* settle;
      yield* dispatch;
      // The wake's own turn fails before the prompt, and so does the next one.
      yield* begin(offers[0]!.messageId);
      yield* end;
      yield* begin();
      assert.include(yield* commands.news("prompt"), "- a ended");
      yield* end;
      yield* settle;
      assert.lengthOf(offers, 1);

      yield* begin();
      assert.include(yield* commands.news("prompt"), "- a ended");
      yield* (yield* start("b"))();
      yield* settle;
      assert.include(yield* commands.news("tool"), "- b ended");
      // Stop can cut off the tool's answer, not the prompt that the agent works on.
      yield* commands.answered({ cancelled: true });
      yield* end;
      yield* begin();
      const again = yield* commands.news("prompt");
      assert.include(again, "- b ended");
      assert.notInclude(again, "- a ended");
      yield* commands.answered({ cancelled: false });
      yield* end;
      yield* begin();
      assert.isUndefined(yield* commands.news("prompt"));
    }),
  );

  it.effect("wakes for a VM that failed, but not for one that was stopped", () =>
    Effect.gen(function* () {
      for (const failed of [true, false]) {
        const { commands, offers, start, settle } = yield* setup(failed);
        yield* (yield* start("a"))({ code: 255, lost: true });
        yield* settle;
        assert.lengthOf(offers, failed ? 1 : 0);
        assert.isEmpty(commands.tasks());
      }
    }),
  );

  it.effect("stops waking a thread whose user doesn't write", () =>
    Effect.gen(function* () {
      const { commands, offers, start, begin, end, dispatch, settle } = yield* setup();
      for (let round = 0; round < VM_WATCH_WAKE_LIMIT + 5; round += 1) {
        yield* (yield* start(`a${round}`))();
        yield* settle;
        if (offers.length <= round) continue;
        yield* dispatch;
        yield* begin(offers[round]!.messageId);
        yield* end;
      }
      assert.lengthOf(offers, VM_WATCH_WAKE_LIMIT);
      assert.include(offers.at(-1)!.detail!, "doesn't wake you again");
      assert.notInclude(offers.at(-2)!.detail!, "doesn't wake you again");
      yield* commands.userWrote;
      yield* begin();
      yield* end;
      yield* settle;
      assert.lengthOf(offers, VM_WATCH_WAKE_LIMIT + 1);
    }),
  );

  it.effect("lets the VM sleep after hours without a turn, and holds it again with the next", () =>
    Effect.gen(function* () {
      const { log, start, begin, end } = yield* setup();
      yield* begin();
      yield* start("a");
      yield* TestClock.adjust("5 hours");
      yield* end;
      yield* TestClock.adjust("3 hours");
      assert.isEmpty(log);
      yield* TestClock.adjust("2 hours");
      assert.deepEqual(log, ["idle a"]);
      yield* begin();
      yield* TestClock.adjust("5 hours");
      assert.deepEqual(log, ["idle a", "wake a"]);
    }),
  );
});
