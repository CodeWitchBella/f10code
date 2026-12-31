import * as NodeProcess from "node:process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GuestAgent from "./guestAgent.ts";
import { GUEST_AGENT_BUILD_PATH } from "./guestAgentDrive.ts";

// Built by `cargo build` in native/vm-agent (`vp run vm:image` builds it).
const agentBinary = await Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const binary = path.join(
    yield* path.fromFileUrl(new URL("../../..", import.meta.url)),
    GUEST_AGENT_BUILD_PATH,
  );
  return (yield* fs.exists(binary)) ? binary : undefined;
}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

const decoder = new TextDecoder();
const text = (stream: Stream.Stream<Uint8Array, GuestAgent.GuestAgentError>) =>
  stream.pipe(
    Stream.runFold(
      () => "",
      (all, chunk) => all + decoder.decode(chunk),
    ),
  );

// The agent on a plain Unix socket, as the guest runs it on vsock but without switching users.
const agentThatReapsAfter = Effect.fnUntraced(function* (seconds: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-agent-" });
  const target = { path: path.join(directory, "agent.sock") } satisfies GuestAgent.GuestAgentTarget;
  const child = yield* spawner.spawn(
    ChildProcess.make(agentBinary!, ["--unix", target.path, "--reap-after", `${seconds}`], {
      stdin: "ignore",
    }),
  );
  // It prints `ready` once it accepts connections.
  yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(1), Stream.runDrain);
  return { target, directory, child };
});

const agent = agentThatReapsAfter(1);

/** Holds `lock` until its session ends. */
const holdLock = Effect.fnUntraced(function* (target: GuestAgent.GuestAgentTarget, lock: string) {
  const holder = yield* GuestAgent.openDetachable(target, {
    command: ["/usr/bin/flock", lock, "/bin/sh", "-c", "echo locked; exec sleep 100"],
    env: baseEnv,
    cwd: "/",
  });
  yield* holder.stdout.pipe(Stream.take(1), Stream.runDrain);
  return holder;
});
const lockFree = Effect.fnUntraced(function* (target: GuestAgent.GuestAgentTarget, lock: string) {
  const waiter = yield* GuestAgent.open(target, {
    command: ["/usr/bin/flock", lock, "/bin/echo", "free"],
    env: baseEnv,
    cwd: "/",
  });
  return yield* text(waiter.stdout);
}, Effect.scoped);

const baseEnv = { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" };

// Real time: these wait on a real process.
describe.skipIf(agentBinary === undefined)("guest agent", () => {
  it.live("answers a ping with its protocol version", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      assert.strictEqual(yield* GuestAgent.ping(target), GuestAgent.GUEST_AGENT_PROTOCOL);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs a command with exactly the given environment and directory", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      const process = yield* GuestAgent.open(target, {
        command: ["/bin/sh", "-c", 'echo "$PWD $T3_VALUE ${HOME-unset}"; echo oops >&2; exit 3'],
        env: { ...baseEnv, T3_VALUE: "kept" },
        cwd: "/tmp",
      });
      const [stdout, stderr, exit] = yield* Effect.all(
        [text(process.stdout), text(process.stderr), process.exit],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(stdout, "/tmp kept unset\n");
      assert.strictEqual(stderr, "oops\n");
      assert.deepStrictEqual(exit, { code: 3, signal: undefined });
      assert.isNumber(yield* process.session);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("passes stdin through until it ends", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      const process = yield* GuestAgent.open(target, {
        command: ["/bin/cat"],
        env: baseEnv,
        cwd: "/",
      });
      yield* process.write(new TextEncoder().encode("hello agent"));
      yield* process.endInput;
      assert.strictEqual(yield* text(process.stdout), "hello agent");
      assert.strictEqual((yield* process.exit).code, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The host ends a command's input after starting it, by when a quick one may have exited.
  it.live("takes input after the process exited", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      const process = yield* GuestAgent.open(target, {
        command: ["/bin/true"],
        env: baseEnv,
        cwd: "/",
      });
      assert.strictEqual((yield* process.exit).code, 0);
      // A second round trip, by when an agent that hangs up first has.
      yield* GuestAgent.ping(target);
      yield* process.write(new TextEncoder().encode("late"));
      yield* process.endInput;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("fails a write once the agent is gone", () =>
    Effect.gen(function* () {
      const { target, child } = yield* agent;
      const process = yield* GuestAgent.open(target, {
        command: ["/bin/sleep", "1"],
        env: baseEnv,
        cwd: "/",
      });
      yield* process.session;
      yield* child.kill({ killSignal: "SIGKILL" });
      assert.isTrue((yield* process.exit).lost);
      const error = yield* process.endInput.pipe(Effect.flip);
      assert.strictEqual(error.reason, "closed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reports a missing directory or program as a shell would", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      const missingDirectory = yield* GuestAgent.open(target, {
        command: ["/bin/true"],
        env: baseEnv,
        cwd: "/nonexistent-t3",
      });
      assert.strictEqual((yield* missingDirectory.exit).code, 1);
      assert.isUndefined(yield* missingDirectory.session);
      const missingProgram = yield* GuestAgent.open(target, {
        command: ["/nonexistent-t3"],
        env: baseEnv,
        cwd: "/",
      });
      assert.strictEqual((yield* missingProgram.exit).code, 127);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("signals the whole session, background processes included", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      const process = yield* GuestAgent.open(target, {
        command: ["/bin/sh", "-c", "sleep 100 & echo started; wait"],
        env: baseEnv,
        cwd: "/",
      });
      yield* process.stdout.pipe(Stream.take(1), Stream.runDrain);
      yield* process.signal("SIGTERM");
      // The sleep holds stdout too: it ends, and the exit is sent, only once the sleep died.
      yield* Stream.runDrain(process.stdout);
      assert.deepStrictEqual(yield* process.exit, { code: 255, signal: 15 });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends the session when the connection closes first", () =>
    Effect.gen(function* () {
      const { target, directory } = yield* agent;
      const lock = `${directory}/lock`;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const holder = yield* GuestAgent.open(target, {
            command: ["/usr/bin/flock", lock, "/bin/sh", "-c", "echo locked; exec sleep 100"],
            env: baseEnv,
            cwd: "/",
          });
          yield* holder.stdout.pipe(Stream.take(1), Stream.runDrain);
        }),
      );
      // Takes the lock only once the closed connection's session is gone.
      const waiter = yield* GuestAgent.open(target, {
        command: ["/usr/bin/flock", lock, "/bin/echo", "free"],
        env: baseEnv,
        cwd: "/",
      });
      assert.strictEqual(yield* text(waiter.stdout), "free\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "keeps a detachable process across a dropped connection, resending what each missed",
    () =>
      Effect.gen(function* () {
        const { target, directory } = yield* agent;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const encoder = new TextEncoder();
        // The guest prints while detached, between these two pipes the test drives.
        const release = path.join(directory, "release");
        const printed = path.join(directory, "printed");
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const mkfifo = yield* spawner.spawn(ChildProcess.make("mkfifo", [release, printed]));
        assert.equal(yield* mkfifo.exitCode, 0);
        const process = yield* GuestAgent.openDetachable(target, {
          command: [
            "/bin/sh",
            "-c",
            'read a; echo "got $a"; read b < "$1"; echo "$b"; echo > "$2"; read c; echo "got $c"; cat',
            "sh",
            release,
            printed,
          ],
          env: baseEnv,
          cwd: "/",
        });
        yield* process.write(encoder.encode("one\n"));
        const output: string[] = [];
        const first = yield* Deferred.make<void>();
        const collected = yield* process.stdout.pipe(
          Stream.runForEach((chunk) =>
            Effect.sync(() => output.push(decoder.decode(chunk))).pipe(
              Effect.andThen(Deferred.succeed(first, undefined)),
            ),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(first);
        assert.strictEqual(output.join(""), "got one\n");
        yield* process.detach;
        assert.isFalse(yield* process.attached);
        // Written while detached, so it reaches the guest only on reattach.
        yield* process.write(encoder.encode("three\n"));
        yield* fs.writeFileString(release, "two\n");
        yield* fs.readFileString(printed);
        yield* process.reattach(target);
        assert.isTrue(yield* process.attached);
        yield* process.endInput;
        yield* Fiber.join(collected);
        assert.strictEqual(output.join(""), "got one\ntwo\ngot three\n");
        assert.deepStrictEqual(yield* process.exit, { code: 0, signal: undefined });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends a detachable process nobody reattaches, and when its scope closes", () =>
    Effect.gen(function* () {
      const { target, directory } = yield* agent;
      const lock = `${directory}/lock`;
      const abandoned = yield* holdLock(target, lock);
      yield* abandoned.detach;
      assert.strictEqual(yield* lockFree(target, lock), "free\n");
      const refused = yield* abandoned.reattach(target).pipe(Effect.flip);
      assert.strictEqual(refused.reason, "refused");
      assert.deepStrictEqual(yield* abandoned.exit, { code: 255, signal: undefined, lost: true });

      yield* Effect.scoped(holdLock(target, lock));
      assert.strictEqual(yield* lockFree(target, lock), "free\n");

      // One that never reads its input can't keep the scope open.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const silent = yield* GuestAgent.openDetachable(target, {
            command: ["/bin/sleep", "100"],
            env: baseEnv,
            cwd: "/",
          });
          const written = yield* silent
            .write(new Uint8Array(16 * 1024 * 1024))
            .pipe(Effect.timeoutOption("500 millis"));
          assert.isTrue(Option.isNone(written));
        }),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("ends a process whose scope closes while a reattach waits for the guest", () =>
    Effect.gen(function* () {
      const { target, directory, child } = yield* agentThatReapsAfter(60);
      const lock = `${directory}/lock`;
      const scope = yield* Scope.make();
      const process = yield* holdLock(target, lock).pipe(Scope.provide(scope));
      yield* process.detach;
      NodeProcess.kill(child.pid, "SIGSTOP");
      const reattaching = yield* Effect.forkChild(process.reattach(target));
      const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
      const closed = yield* Fiber.await(closing).pipe(Effect.timeoutOption("1500 millis"));
      assert.isTrue(Option.isNone(closed));
      NodeProcess.kill(child.pid, "SIGCONT");
      yield* Fiber.join(reattaching);
      yield* Fiber.join(closing);
      assert.strictEqual(
        yield* lockFree(target, lock).pipe(Effect.timeout("10 seconds")),
        "free\n",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs a terminal that follows resizes", () =>
    Effect.gen(function* () {
      const { target } = yield* agent;
      const process = yield* GuestAgent.open(target, {
        command: ["/bin/sh"],
        env: { ...baseEnv, TERM: "dumb", PS1: "" },
        cwd: "/",
        pty: { cols: 100, rows: 30 },
      });
      const encoder = new TextEncoder();
      yield* process.write(encoder.encode("stty size; tty\n"));
      let output = "";
      yield* process.stdout.pipe(
        Stream.map((chunk) => (output += decoder.decode(chunk))),
        Stream.takeUntil(() => output.includes("/dev/pts/")),
        Stream.runDrain,
      );
      assert.include(output, "30 100");
      yield* process.resize(120, 40);
      yield* process.write(encoder.encode("stty size; exit 4\n"));
      assert.include(yield* text(process.stdout), "40 120");
      assert.strictEqual((yield* process.exit).code, 4);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("guest agent frames", () => {
  it("decodes frames split across chunks", () => {
    const decode = GuestAgent.makeFrameDecoder();
    const wire = new Uint8Array([
      ...GuestAgent.encodeFrame(0x82, new TextEncoder().encode("abc")),
      ...GuestAgent.encodeFrame(0x84, new Uint8Array(5)),
    ]);
    assert.deepStrictEqual(decode(wire.subarray(0, 4)), []);
    const frames = decode(wire.subarray(4));
    assert.deepStrictEqual(
      frames.map((frame) => [frame.kind, frame.payload.length]),
      [
        [0x82, 3],
        [0x84, 5],
      ],
    );
  });

  it("refuses an oversized frame", () => {
    const decode = GuestAgent.makeFrameDecoder();
    assert.throws(() => decode(new Uint8Array([0x82, 0xff, 0xff, 0xff, 0xff])));
  });
});
