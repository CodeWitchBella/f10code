import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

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
const agent = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-agent-" });
  const target = { path: path.join(directory, "agent.sock") } satisfies GuestAgent.GuestAgentTarget;
  const child = yield* spawner.spawn(
    ChildProcess.make(agentBinary!, ["--unix", target.path], { stdin: "ignore" }),
  );
  // It prints `ready` once it accepts connections.
  yield* child.stdout.pipe(Stream.decodeText(), Stream.splitLines, Stream.take(1), Stream.runDrain);
  return { target, directory };
});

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
