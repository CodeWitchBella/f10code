import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { VmRuntime } from "./VmRuntime.ts";
import * as VmRuntimeFake from "./VmRuntimeFake.ts";

const threadId = ThreadId.make("thread-fake");
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const text = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.runCollect,
    Effect.map((chunks) => chunks.map((chunk) => decoder.decode(chunk)).join("")),
  );

const layer = VmRuntimeFake.layer().pipe(Layer.provide(NodeServices.layer));

describe("fake VmRuntime", () => {
  it.effect("tracks the VM state through ensure, stop and delete", () =>
    Effect.gen(function* () {
      const runtime = yield* VmRuntime;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const states = yield* runtime.state(threadId).pipe(
        Stream.map((state) => (state.deleted === true ? "deleted" : state.status)),
        Stream.take(5),
        Stream.runCollect,
        Effect.forkScoped({ startImmediately: true }),
      );

      assert.isTrue((yield* runtime.ensure(threadId)).createdDisk);
      assert.isFalse((yield* runtime.ensure(threadId)).createdDisk);
      yield* runtime.stop(threadId);
      const restarted = yield* runtime.ensure(threadId);
      assert.isFalse(restarted.createdDisk);
      yield* runtime.delete(threadId);

      assert.deepEqual(yield* Fiber.join(states), [
        "absent",
        "running",
        "stopped",
        "running",
        "deleted",
      ]);
      assert.deepEqual(
        (yield* fake.calls).map((call) => call.type),
        ["ensure", "ensure", "stop", "ensure", "delete"],
      );
      const stale = yield* restarted.exec({ command: ["true"] }).pipe(Effect.flip);
      assert.equal(stale._tag, "VmNotRunningError");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("hands each spawned process to the test to drive", () =>
    Effect.gen(function* () {
      const runtime = yield* VmRuntime;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const vm = yield* runtime.ensure(threadId);

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const process = yield* vm.spawn({
            command: ["claude", "--print"],
            env: { ANTHROPIC_BASE_URL: "http://api.t3.internal" },
          });
          const spawned = yield* Queue.take(fake.spawned);
          yield* Stream.run(Stream.make(encoder.encode("prompt")), process.stdin);
          const received = yield* text(spawned.stdin);
          yield* spawned.writeStdout(`echo:${received}`);
          yield* spawned.exit(0);
          return {
            env: spawned.env,
            stdout: yield* text(process.stdout),
            exitCode: yield* process.exitCode,
          };
        }),
      );
      assert.deepEqual(result, {
        env: { ANTHROPIC_BASE_URL: "http://api.t3.internal" },
        stdout: "echo:prompt",
        exitCode: 0,
      });

      const abandoned = yield* Effect.scoped(
        vm.spawn({ command: ["sleep", "100"] }).pipe(Effect.andThen(Queue.take(fake.spawned))),
      );
      assert.equal(yield* abandoned.killed, "SIGKILL");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("copies files in and pulls a guest directory out", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const runtime = yield* VmRuntime;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const vm = yield* runtime.ensure(threadId);
      const mirror = path.join(yield* fs.makeTempDirectoryScoped(), "mirror");

      yield* vm.copyIn({
        guestPath: "/home/agent/.claude/projects/-workspace/a.jsonl",
        data: encoder.encode("{}\n"),
      });
      fake.guestFiles(threadId).set("/home/agent/.claude/tasks/t.json", encoder.encode("[]"));
      const pulled = yield* vm.pull({ guestPath: "/home/agent/.claude/", hostPath: mirror });

      assert.deepEqual(pulled, Option.some({ files: 2, bytes: 5 }));
      assert.equal(
        yield* fs.readFileString(path.join(mirror, "projects/-workspace/a.jsonl")),
        "{}\n",
      );
      assert.equal(yield* fs.readFileString(path.join(mirror, "tasks/t.json")), "[]");
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, NodeServices.layer))),
  );

  it.effect("reports the availability a test sets", () =>
    Effect.gen(function* () {
      const runtime = yield* VmRuntime;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      assert.deepEqual(yield* runtime.availability, { available: true });
      yield* fake.setAvailability({ available: false, reason: "kvm-unavailable" });
      assert.deepEqual(yield* runtime.availability, {
        available: false,
        reason: "kvm-unavailable",
      });
    }).pipe(Effect.provide(layer)),
  );
});
