// oxlint-disable effecttsgo/node-builtin-import -- the tools answer Node requests, and their guest is a folder here.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeStream from "node:stream";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import { type VmCommand, type VmHandle, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { makeVmBackgroundCommands } from "./VmBackgroundCommands.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";
import { makeVmWorkTools } from "./VmWorkTools.ts";

const hostPath = process.env.PATH;
const threadId = ThreadId.make("thread-work-tools");
const unused = () => Effect.die("not used by the work tools");

/** Runs what the guest would with the host's tools, in a session that ends with its scope. */
const hostGuest = (home: string): VmHandle => {
  const spawn = Effect.fnUntraced(function* (input: VmCommand) {
    const [command = "", ...args] = input.command;
    const child = NodeChildProcess.spawn(command, args, {
      cwd: home,
      env: { PATH: hostPath, HOME: home },
      detached: true,
    });
    const ended = yield* Deferred.make<number>();
    child.on("close", (code) => Deferred.doneUnsafe(ended, Effect.succeed(code ?? 255)));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        try {
          process.kill(-child.pid!, "SIGKILL");
        } catch {
          // It has ended.
        }
      }),
    );
    const read = (stream: NodeStream.Readable) =>
      Stream.fromAsyncIterable(stream as AsyncIterable<Uint8Array>, (cause) => cause).pipe(
        Stream.orDie,
      );
    return {
      stdin: Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => void child.stdin.write(chunk)),
      ).pipe(Sink.mapEffect(() => Effect.sync(() => void child.stdin.end()))),
      stdout: read(child.stdout),
      stderr: read(child.stderr),
      exitCode: Deferred.await(ended),
      exit: Effect.map(Deferred.await(ended), (code) => ({ code, signal: undefined })),
      kill: () => Effect.void,
    };
  });
  return {
    vmId: VmId.make(threadId),
    createdDisk: false,
    spawn,
    spawnPersistent: (input) =>
      Effect.gen(function* () {
        const process = yield* spawn(input);
        // Node tells of an exit only once all output was read.
        yield* Effect.forkScoped(Stream.runDrain(process.stderr));
        return {
          ...process,
          wake: Effect.succeed(true),
          pid: Effect.undefined,
          stillRuns: Effect.succeed(true),
          idle: Effect.void,
        };
      }),
    exec: unused,
    openPty: unused,
    copyIn: unused,
    copyInDirectory: unused,
    pull: unused,
  };
};

const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-work-tools-" });
  const folder = `${home}/workspace`;
  yield* fs.makeDirectory(folder);
  const handle = hostGuest(home);
  const scope = yield* Effect.acquireRelease(Scope.make(), (made) => Scope.close(made, Exit.void));
  const commands = yield* makeVmBackgroundCommands({
    threadId,
    wakes: new Map(),
    offer: () => Effect.void,
    changed: Effect.void,
    vmFailed: Effect.succeed(false),
    wakeEnded: () => Effect.succeed(false),
    serverStops: () => false,
  });
  const place = { threadId, vmId: VmId.make(threadId), branch: "main", folder };
  const tools = yield* makeVmWorkTools(place, commands).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(VmRuntime, {
          ...VmRuntime.defaultValue(),
          ensure: () => Effect.succeed(handle),
        }),
        Layer.succeed(VmThreadWorkspace, {
          ...VmThreadWorkspace.defaultValue(),
          prepare: () => Effect.succeed(handle),
          checkingOut: () => Stream.succeed(false),
        }),
      ),
    ),
    Effect.provideService(Scope.Scope, scope),
  );
  const run = yield* FiberSet.makeRuntimePromise<never>();
  const server = NodeHttp.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      void run(
        tools.handler({ request, response, body: body === "" ? undefined : JSON.parse(body) }),
      );
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () => Effect.sync(() => (server.close(), server.closeAllConnections())),
  );
  const client = new Client({ name: "agent", version: "1" });
  const { port } = server.address() as NodeNet.AddressInfo;
  yield* Effect.promise(() =>
    client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`))),
  );
  const call = Effect.fnUntraced(function* (name: string, input: Record<string, unknown>) {
    const result = yield* Effect.promise((signal) =>
      client.callTool({ name, arguments: input }, undefined, { signal }),
    );
    const content = result.content as ReadonlyArray<{
      readonly text?: string;
      readonly mimeType?: string;
    }>;
    return {
      text: content.map((block) => block.text ?? "").join(""),
      image: content[0]?.mimeType,
      failed: result.isError === true,
    };
  });
  return { fs, folder, tools, client, call, close: Scope.close(scope, Exit.void) };
});

/** A named pipe that a command holds open while it lives; `died` completes once all of it is gone. */
const watchLife = Effect.fnUntraced(function* (folder: string) {
  const pipe = `${folder}/life`;
  NodeChildProcess.execFileSync("mkfifo", [pipe]);
  const started = yield* Deferred.make<void>();
  const died = yield* Deferred.make<void>();
  const reader = NodeChildProcess.spawn("cat", [pipe], { stdio: ["ignore", "pipe", "ignore"] });
  reader.stdout.once("data", () => Deferred.doneUnsafe(started, Effect.void));
  reader.once("close", () => Deferred.doneUnsafe(died, Effect.void));
  yield* Effect.addFinalizer(() => Effect.sync(() => reader.kill()));
  return {
    command: `exec 9>'${pipe}'; echo up >&9; sleep 300 & wait`,
    started: Deferred.await(started),
    died: Deferred.await(died),
  };
});

describe("VmWorkTools", () => {
  it.live("reads, changes and searches files, and says what went wrong", () =>
    Effect.gen(function* () {
      const { fs, folder, call, client } = yield* setup;
      const listed = yield* Effect.promise(() => client.listTools());
      assert.deepEqual(
        listed.tools.map(({ name }) => name),
        ["shell", "shell_output", "shell_stop", "read", "write", "edit", "grep", "glob"],
      );
      NodeChildProcess.execFileSync("git", ["init", "-q", folder]);
      yield* fs.writeFileString(`${folder}/.gitignore`, "ignored\n");

      assert.equal(
        (yield* call("write", { path: "src/$& a.ts", content: "one\ntwo\ntwo\n" })).text,
        "Created src/$& a.ts",
      );
      assert.equal(
        (yield* call("read", { path: "src/$& a.ts", offset: 2, limit: 1 })).text,
        "2: two\n(more follows; go on with offset 3)",
      );
      const twice = yield* call("edit", {
        path: "src/$& a.ts",
        oldString: "two",
        newString: "$&",
      });
      assert.isTrue(twice.failed);
      assert.include(twice.text, "2 times");
      yield* call("edit", { path: "src/$& a.ts", oldString: "one", newString: "$& $1" });
      assert.equal(yield* fs.readFileString(`${folder}/src/$& a.ts`), "$& $1\ntwo\ntwo\n");

      yield* call("write", { path: "ignored/b.tsx", content: "two" });
      assert.equal(
        (yield* call("grep", { pattern: "^two$", include: "*.{ts,tsx}" })).text,
        "src/$& a.ts:2:two\nsrc/$& a.ts:3:two",
      );
      assert.include(
        (yield* call("grep", { pattern: "two", path: "ignored" })).text,
        "b.tsx:1:two",
      );
      assert.equal((yield* call("glob", { pattern: "**/*.{ts,tsx}" })).text, "src/$& a.ts");
      assert.include((yield* call("glob", { pattern: "**/*.tsx", path: "ignored" })).text, "b.tsx");
      assert.equal((yield* call("grep", { pattern: "absent" })).text, "(nothing found)");
      // Expanding its braces would hold up the server.
      const long = `{${",".repeat(40_000)}`;
      assert.include((yield* call("glob", { pattern: long })).text, "Invalid arguments");
      assert.include((yield* call("grep", { pattern: "a", include: long })).text, "Invalid arg");
      yield* call("write", { path: "ignored/secret", content: "two" });
      yield* fs.chmod(`${folder}/ignored/secret`, 0);
      assert.include(
        (yield* call("grep", { pattern: "two", path: "ignored" })).text,
        "b.tsx:1:two",
      );

      yield* fs.writeFile(
        `${folder}/a.png`,
        new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      assert.equal((yield* call("read", { path: "a.png" })).image, "image/png");
      for (const [path, problem] of [
        ["absent", "doesn't exist"],
        ["src", "is a folder"],
        ["/dev/zero", "not a regular file"],
        ["", "not a path"],
      ] as const) {
        const refused = yield* call("read", { path });
        assert.isTrue(refused.failed);
        assert.include(refused.text, problem);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("limits what one answer holds", () =>
    Effect.gen(function* () {
      const { call } = yield* setup;
      const shell = yield* call("shell", {
        command: "echo first; seq 1 200000; echo last; exit 3",
      });
      assert.isBelow(shell.text.length, 50_000);
      assert.match(shell.text, /^first\n/);
      assert.match(shell.text, /the middle is left out/);
      assert.match(shell.text, /last\n\n\(exit code 3\)$/);
      yield* call("shell", { command: "seq 1 200000 >many; tr '\\n' ' ' <many >long" });
      for (const [tool, input] of [
        ["read", { path: "many" }],
        ["read", { path: "long" }],
        ["grep", { pattern: "1" }],
        ["shell", { command: "cat long long" }],
        ["shell", { command: "yes '' | head -n 20000" }],
      ] as const) {
        // OpenCode cuts a longer one, and says that the rest is where no tool can read it.
        const { text } = yield* call(tool, input);
        assert.isBelow(Buffer.byteLength(text), 50 * 1024);
        assert.isBelow(text.split("\n").length, 2_000);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("ends a command with its call, the turn, its time or the agent's process", () =>
    Effect.gen(function* () {
      const { folder, tools, call, close } = yield* setup;
      const running = Effect.fnUntraced(function* (name: string, timeout?: number) {
        NodeChildProcess.execFileSync("mkdir", [`${folder}/${name}`]);
        const life = yield* watchLife(`${folder}/${name}`);
        const calling = yield* call("shell", {
          command: life.command,
          ...(timeout === undefined ? {} : { timeout }),
        }).pipe(Effect.forkScoped);
        yield* life.started;
        return { life, calling };
      });
      const timed = yield* running("timed", 200);
      yield* timed.life.died;
      assert.deepEqual(yield* Fiber.join(timed.calling), {
        text: "(stopped after 200 ms)",
        image: undefined,
        failed: true,
      });
      const cancelled = yield* running("cancelled");
      yield* Fiber.interrupt(cancelled.calling);
      yield* cancelled.life.died;
      const turn = yield* running("turn");
      yield* tools.stopCalls;
      yield* turn.life.died;
      assert.equal((yield* Fiber.join(turn.calling)).text, "The call was stopped.");
      const process = yield* running("process");
      yield* close;
      yield* process.life.died;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps a background command after its call, and stops it when told to", () =>
    Effect.gen(function* () {
      const { folder, call } = yield* setup;
      const life = yield* watchLife(folder);
      const started = yield* call("shell", {
        command: `echo hello; ${life.command}`,
        background: true,
      });
      const id = /id ([0-9a-f]{8})/.exec(started.text)?.[1] ?? "";
      yield* life.started;
      assert.equal((yield* call("shell_output", { id })).text, "(still running)\nhello\n");
      assert.equal((yield* call("shell_stop", { id })).text, "Stopped.");
      yield* life.died;
      assert.isTrue((yield* call("shell_stop", { id })).failed);
      assert.isTrue((yield* call("shell_output", { id: "../../etc" })).failed);

      // The agent hears of an end with its next call, once.
      yield* call("shell", { command: "sleep 0.3; exit 3", background: true });
      const news = yield* call("shell", { command: "sleep 0.2; echo" }).pipe(
        Effect.repeat({ until: ({ text }) => text.includes("no longer running"), times: 20 }),
      );
      assert.match(news.text, /[0-9a-f]{8} ended with exit code 3: "sleep 0.3; exit 3"/);
      assert.notInclude((yield* call("shell", { command: "echo" })).text, "no longer running");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
