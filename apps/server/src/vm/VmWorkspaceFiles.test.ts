import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { type VmState, VmId } from "@t3tools/contracts/vm";
import {
  type VmCommand,
  type VmHandle,
  VmNotRunningError,
  VmRuntime,
} from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VmWorkspaceFiles from "./VmWorkspaceFiles.ts";

const vmThread = ThreadId.make("thread-vm-files");
const hostThread = ThreadId.make("thread-host-files");
const unreadableThread = ThreadId.make("thread-unreadable");

const encoder = new TextEncoder();

// The guest's workspace is a host folder here: the scripts run with the host's tools.
const hostGuest = (runner: ProcessRunner.ProcessRunner["Service"], workspace: string): VmHandle => {
  const unused = () => Effect.die("not used by the file browser");
  return {
    vmId: VmId.make(vmThread),
    createdDisk: false,
    spawn: (input: VmCommand) => {
      const [command = "", ...args] = input.command;
      const stdout: Uint8Array[] = [];
      return runner
        .run({
          command,
          args,
          cwd: workspace,
          env: { ...process.env },
          onStdoutChunk: (chunk) => stdout.push(chunk),
          outputMode: "truncate",
        })
        .pipe(
          Effect.orDie,
          Effect.map((result) => ({
            stdin: Sink.drain,
            stdout: Stream.fromIterable(stdout),
            stderr: Stream.make(encoder.encode(result.stderr)),
            exitCode: Effect.succeed(Number(result.code ?? 255)),
            exit: Effect.succeed({ code: Number(result.code ?? 255), signal: undefined }),
            kill: () => Effect.void,
          })),
        );
    },
    spawnPersistent: unused,
    exec: unused,
    openPty: unused,
    copyIn: unused,
    copyInDirectory: unused,
    pull: unused,
  };
};

const filesFor = Effect.fn("filesFor")(function* (
  handle: VmHandle,
  options: { readonly state?: () => VmState; readonly onEnsure?: () => void } = {},
) {
  return yield* VmWorkspaceFiles.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            threadId === unreadableThread
              ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
              : Effect.succeed({
                  id: threadId,
                  ...(threadId === vmThread ? { isolation: "vm" } : {}),
                } as unknown as OrchestrationV2ThreadShell),
        }),
        Layer.succeed(VmRuntime, {
          ...VmRuntime.defaultValue(),
          ensure: (vmId, ensureOptions) =>
            Effect.suspend(() => {
              const state = options.state?.() ?? { status: "running" };
              if (ensureOptions?.needs !== "memory") return Effect.die("a read may boot this VM");
              if (state.status !== "running" && state.hibernated !== true) {
                return Effect.fail(new VmNotRunningError({ vmId }));
              }
              options.onEnsure?.();
              return Effect.succeed(handle);
            }),
          state: () => Stream.make(options.state?.() ?? { status: "running" }),
        }),
      ),
    ),
  );
});

const workspaceFixture = Effect.fn("workspaceFixture")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-files-" });
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  yield* fileSystem.makeDirectory(path.join(workspace, "src", "nested"), { recursive: true });
  yield* fileSystem.makeDirectory(outside);
  yield* fileSystem.writeFileString(path.join(outside, "secret.txt"), "host secret\n");
  const write = (file: string, text: string | Uint8Array) =>
    typeof text === "string"
      ? fileSystem.writeFileString(path.join(workspace, file), text)
      : fileSystem.writeFile(path.join(workspace, file), text);
  yield* write("README.md", "# Hello\n");
  yield* write("src/app.ts", "export const greeting = 'hello';\nconst other = 1;\n");
  yield* write("src/nested/util.ts", "export const hello = () => greeting;\n");
  yield* write("debug.log", "ignored\n");
  yield* write(".gitignore", "*.log\n");
  yield* write("image.bin", new Uint8Array([0x89, 0x50, 0x00, 0x01]));
  yield* fileSystem.symlink(outside, path.join(workspace, "escape"));
  yield* fileSystem.symlink(path.join(outside, "secret.txt"), path.join(workspace, "secret.txt"));
  yield* fileSystem.symlink("..", path.join(workspace, "src", "loop"));
  const runner = yield* ProcessRunner.make();
  yield* runner.run({ command: "git", args: ["init", "--quiet"], cwd: workspace });
  return { workspace, runner, write };
});

it.effect("lists, reads and searches a VM thread's guest workspace", () =>
  Effect.gen(function* () {
    const { workspace, runner } = yield* workspaceFixture();
    const files = yield* filesFor(hostGuest(runner, workspace));

    const root = yield* files.list(vmThread, { cwd: "vm-thread:x", directoryPath: "" });
    assert.isFalse(root.truncated);
    const expectedRoot: typeof root.entries = [
      { path: ".gitignore", kind: "file" },
      { path: "debug.log", kind: "file", ignored: true },
      { path: "escape", kind: "directory" },
      { path: "image.bin", kind: "file" },
      { path: "README.md", kind: "file" },
      { path: "secret.txt", kind: "file" },
      { path: "src", kind: "directory" },
    ];
    const byPath = (left: { path: string }, right: { path: string }) =>
      left.path.localeCompare(right.path);
    assert.deepEqual(root.entries.toSorted(byPath), expectedRoot.toSorted(byPath));
    const src = yield* files.list(vmThread, { cwd: "vm-thread:x", directoryPath: "src" });
    assert.deepEqual(src.entries.map((entry) => entry.path).toSorted(), [
      "src/app.ts",
      "src/loop",
      "src/nested",
    ]);

    // Links out of the workspace and folders that are their own ancestors stay closed.
    const escape = yield* Effect.flip(
      files.list(vmThread, { cwd: "vm-thread:x", directoryPath: "escape" }),
    );
    assert.include(escape.message, "outside the VM's workspace");
    const loop = yield* Effect.flip(
      files.list(vmThread, { cwd: "vm-thread:x", directoryPath: "src/loop" }),
    );
    assert.include(loop.message, "links back");
    const traversal = yield* Effect.flip(
      files.list(vmThread, { cwd: "vm-thread:x", directoryPath: "src/../.." }),
    );
    assert.include(traversal.message, "outside the VM's workspace");

    const read = yield* files.readFile(vmThread, {
      cwd: "vm-thread:x",
      relativePath: "/workspace/src/app.ts",
    });
    assert.equal(read.relativePath, "src/app.ts");
    assert.equal(read.contents, "export const greeting = 'hello';\nconst other = 1;\n");
    assert.isFalse(read.truncated);
    assert.isTrue(read.readOnly);

    const failure = (relativePath: string) =>
      files.readFile(vmThread, { cwd: "vm-thread:x", relativePath }).pipe(
        Effect.flip,
        Effect.map((error) => error.failure),
      );
    assert.equal(yield* failure("image.bin"), "binary_file");
    assert.equal(yield* failure("secret.txt"), "resolved_path_outside_root");
    assert.equal(yield* failure("../outside/secret.txt"), "workspace_path_outside_root");
    assert.equal(yield* failure("/etc/passwd"), "workspace_path_outside_root");
    assert.equal(yield* failure("~/.ssh/id_rsa"), "workspace_path_outside_root");
    // The guest's `$(realpath …)` would drop the newline and read README.md.
    assert.equal(yield* failure("README.md\n"), "workspace_path_outside_root");
    assert.equal(yield* failure("src"), "path_not_file");
    assert.equal(yield* failure("missing.txt"), "operation_failed");
    const optional = yield* files.readFile(vmThread, {
      cwd: "vm-thread:x",
      relativePath: "missing.txt",
      allowMissing: true,
    });
    assert.isFalse(optional.exists);

    const found = yield* files.search(vmThread, { cwd: "vm-thread:x", query: "util", limit: 10 });
    assert.deepEqual(found.entries[0], { path: "src/nested/util.ts", kind: "file" });
    const folders = yield* files.search(vmThread, {
      cwd: "vm-thread:x",
      query: "nest",
      limit: 10,
      kind: "directory",
    });
    assert.deepEqual(folders.entries, [{ path: "src/nested", kind: "directory" }]);
    // Ignored files stay out of search, as on the host.
    const ignored = yield* files.search(vmThread, {
      cwd: "vm-thread:x",
      query: "debug",
      limit: 10,
    });
    assert.deepEqual(ignored.entries, []);

    const matches = yield* files.searchContents(vmThread, {
      cwd: "vm-thread:x",
      query: "greeting",
      limit: 10,
      caseSensitive: false,
      wholeWord: true,
      useRegex: false,
    });
    assert.deepEqual(
      matches.matches.map((match) => [match.path, match.lineNumber]),
      [
        ["src/app.ts", 1],
        ["src/nested/util.ts", 1],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a burst of name searches lists the guest's files once", () =>
  Effect.gen(function* () {
    const { workspace, runner } = yield* workspaceFixture();
    const guest = hostGuest(runner, workspace);
    let spawned = 0;
    const files = yield* filesFor({
      ...guest,
      spawn: (input) => Effect.suspend(() => ((spawned += 1), guest.spawn(input))),
    });
    const search = (query: string) =>
      files.search(vmThread, { cwd: "vm-thread:x", query, limit: 10 });
    const [first, second] = yield* Effect.all([search("app"), search("util")], {
      concurrency: "unbounded",
    });
    yield* search("readme");
    assert.deepEqual(first.entries[0], { path: "src/app.ts", kind: "file" });
    assert.deepEqual(second.entries[0], { path: "src/nested/util.ts", kind: "file" });
    assert.equal(spawned, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "reads ranges of one version of the file the guest opened, and bounds a lying guest",
  () =>
    Effect.gen(function* () {
      const { workspace, runner, write } = yield* workspaceFixture();
      const fileSystem = yield* FileSystem.FileSystem;
      yield* write("clip.mp4", "0123456789");
      yield* fileSystem.symlink("/etc/passwd", `${workspace}/passwd.png`);
      yield* fileSystem.symlink("/dev/zero", `${workspace}/zero.png`);
      yield* runner.run({ command: "mkfifo", args: ["pipe.png"], cwd: workspace });
      const guest = hostGuest(runner, workspace);
      let answer: string | undefined;
      let guestPath = "";
      let state: VmState = { status: "running" };
      const files = yield* filesFor(
        {
          ...guest,
          spawn: (input) =>
            answer === undefined
              ? guest.spawn({
                  ...input,
                  command: ["env", `PATH=${guestPath}${process.env.PATH}`, ...input.command],
                })
              : guest.spawn({ ...input, command: ["printf", answer] }),
        },
        { state: () => state },
      );
      const read = (path: string, offset = 0, length = 4, revision?: string) =>
        files
          .readFileRange(vmThread, {
            path,
            offset,
            length,
            ...(revision === undefined ? {} : { revision }),
          })
          .pipe(Effect.map((range) => ({ ...range, text: new TextDecoder().decode(range.bytes) })));
      const refusal = (...args: Parameters<typeof read>) =>
        read(...args).pipe(
          Effect.flip,
          Effect.map((error) => error.failure),
        );

      const { revision, size } = yield* read("clip.mp4", 0, 0);
      assert.equal(size, 10);
      assert.equal((yield* read("/workspace/clip.mp4", 8, 4, revision)).text, "89");
      assert.equal((yield* read("clip.mp4", 3, 4, revision)).text, "3456");

      assert.equal(yield* refusal("passwd.png"), "resolved_path_outside_root");
      assert.equal(yield* refusal("/etc/passwd"), "workspace_path_outside_root");
      assert.equal(yield* refusal("../outside/secret.txt"), "workspace_path_outside_root");
      assert.equal(yield* refusal("zero.png"), "path_not_file");
      assert.equal(yield* refusal("pipe.png"), "path_not_file");

      for (const lie of [
        "4 1:2:3:4\\nabcdefgh",
        "9 1:2:3:4\\nab",
        "-1 1:2:3:4\\n",
        "4 a b\\nabcd",
        "x",
      ]) {
        answer = lie;
        assert.equal(yield* refusal("clip.mp4"), "operation_failed", lie);
      }
      answer = undefined;

      // Changed while it was read: `dd` stands in for the agent, writing after the first stat.
      const bin = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        `${bin}/dd`,
        "#!/bin/sh\ncat <&0 | head -c 4\nprintf z >> clip.mp4\n",
        { mode: 0o755 },
      );
      guestPath = `${bin}:`;
      const changed = yield* Effect.flip(read("clip.mp4", 0, 4, revision));
      assert.equal(changed.message, "That file changed.");
      guestPath = "";

      yield* write("clip.mp4", "abcdefghij");
      assert.equal(yield* refusal("clip.mp4", 0, 4, revision), "operation_failed");
      // `stopping`: a stop or delete that a read waits for and must not undo.
      for (const status of ["stopped", "stopping"] as const) {
        state = { status };
        assert.equal(yield* refusal("clip.mp4"), "operation_failed", status);
      }

      const open = yield* Scope.make();
      const hold = files.holdOpenFile(vmThread).pipe(Scope.provide(open));
      yield* Effect.replicateEffect(hold, 16, { discard: true });
      yield* Effect.flip(hold);
      yield* Scope.close(open, Exit.void);
      yield* Effect.scoped(files.holdOpenFile(vmThread));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("cuts a large file at the preview limit", () =>
  Effect.gen(function* () {
    const { workspace, runner, write } = yield* workspaceFixture();
    yield* write("large.txt", "a".repeat(1024 * 1024 + 10));
    const files = yield* filesFor(hostGuest(runner, workspace));
    const read = yield* files.readFile(vmThread, { cwd: "vm-thread:x", relativePath: "large.txt" });
    assert.isTrue(read.truncated);
    assert.equal(read.byteLength, 1024 * 1024 + 10);
    assert.lengthOf(read.contents, 1024 * 1024);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reads no guest for a host thread, an unreadable thread or a VM without a disk", () =>
  Effect.gen(function* () {
    let ensured = 0;
    let state: VmState = { status: "absent" };
    const handle = { vmId: VmId.make(vmThread) } as VmHandle;
    const files = yield* filesFor(handle, {
      state: () => state,
      onEnsure: () => (ensured += 1),
    });
    const list = (threadId: ThreadId) =>
      files.list(threadId, { cwd: "vm-thread:x", directoryPath: "" }).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );

    assert.include(yield* list(hostThread), "no VM");
    assert.include(yield* list(unreadableThread), "no VM");
    assert.include(yield* list(vmThread), "no VM yet");
    state = { status: "absent", deleted: true };
    assert.include(yield* list(vmThread), "was deleted");
    // A stopped VM would boot from scratch; a hibernated one resumes.
    state = { status: "stopped" };
    assert.include(yield* list(vmThread), "is stopped");
    assert.equal(ensured, 0);
    state = { status: "stopped", hibernated: true };
    yield* Effect.exit(list(vmThread));
    assert.equal(ensured, 1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("parses a guest's listing as untrusted", () => {
  const bytes = encoder.encode(
    [
      "ffgood.txt",
      "ddfolder",
      "ffbad/name",
      "ff..",
      "ff.git",
      "lNdangling",
      "x",
      "",
      "./good.txt",
      "../outside",
    ].join("\0") + "\0",
  );
  const invalidUtf8 = new Uint8Array([0x66, 0x66, 0xff, 0xfe, 0]);
  const listing = VmWorkspaceFiles.parseListing(
    "dir",
    new Uint8Array([...invalidUtf8, ...bytes]),
    false,
  );
  assert.deepEqual(listing, {
    entries: [
      { path: "dir/good.txt", kind: "file", ignored: true },
      { path: "dir/folder", kind: "directory" },
    ],
    truncated: false,
  });
  // A cut-off answer keeps only its whole records and says it was cut.
  assert.deepEqual(VmWorkspaceFiles.parseListing("", encoder.encode("ffa\0ffb"), true), {
    entries: [{ path: "a", kind: "file" }],
    truncated: true,
  });
});

it.effect("reads a file its agent names only from the guest's /workspace and /tmp", () =>
  Effect.gen(function* () {
    const { workspace, runner } = yield* workspaceFixture();
    const files = yield* filesFor(hostGuest(runner, workspace));
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // The script names the guest's folders, and of the two only /tmp is on this machine.
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      directory: "/tmp",
      prefix: "t3-agent-file-",
    });
    const page = path.join(directory, "page.html");
    yield* fileSystem.writeFileString(page, "<!doctype html>");
    yield* fileSystem.symlink("/etc/passwd", path.join(directory, "link.html"));
    yield* fileSystem.makeDirectory(path.join(directory, "folder.html"));
    const read = (file: string, maxBytes = 1_000, thread = vmThread) =>
      files.readAgentFile(thread, { path: file, maxBytes });

    const whole = yield* read(page);
    assert.equal(new TextDecoder().decode(whole.bytes), "<!doctype html>");
    const start = yield* read(page, 5);
    assert.deepEqual([start.size, new TextDecoder().decode(start.bytes)], [15, "<!doc"]);

    const pwned = path.join(directory, "pwned");
    for (const [file, reason] of [
      ["/etc/passwd", "refused"],
      [path.join(directory, "link.html"), "refused"],
      [`${directory}/../../etc/passwd`, "refused"],
      [path.join(directory, "folder.html"), "refused"],
      ["page.html", "refused"],
      [path.join(directory, "missing.html"), "not-found"],
      [`${directory}/$(touch ${pwned})";touch ${pwned};".html`, "not-found"],
    ] as const) {
      assert.equal((yield* Effect.flip(read(file))).reason, reason, file);
    }
    assert.isFalse(yield* fileSystem.exists(pwned));
    // A thread that isn't a VM thread, or can't be read, has no guest to read from.
    for (const thread of [hostThread, unreadableThread]) {
      assert.equal((yield* Effect.flip(read(page, 1_000, thread))).reason, "unavailable");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
