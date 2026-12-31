import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import { VmNotRunningError, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { makeSaveCodexHistory } from "./VmHistory.ts";
import * as VmThreadWorkspace from "./VmThreadWorkspace.ts";

const threadId = ThreadId.make("thread-vm");
const vmId = VmId.make(threadId);
const guestTranscript = "/home/agent/.claude/projects/-workspace/session.jsonl";

const layer = VmThreadWorkspace.layer.pipe(
  Layer.provideMerge(VmRuntimeFake.layer()),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-workspace-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect(
  "gives a fresh disk the thread's branch and the mirror, again after the VM is deleted",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const workspace = yield* VmThreadWorkspace.VmThreadWorkspace;
      const mirror = path.join(baseDir, "vm", "mirrors", threadId);
      yield* fileSystem.makeDirectory(path.join(mirror, "projects", "-workspace"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(mirror, "projects", "-workspace", "session.jsonl"),
        "{}\n",
      );

      const provisioned = () =>
        Effect.gen(function* () {
          const calls = yield* fake.calls;
          const execs = calls.flatMap((call) => (call.type === "exec" ? [call.command] : []));
          assert.include(execs.at(-3) ?? [], "t3/vm-thread");
          assert.deepEqual(execs.at(-1), ["sync"]);
          assert.isTrue(fake.guestFiles(vmId).has(guestTranscript));
        });

      yield* workspace.prepare({ threadId, vmId, branch: "t3/vm-thread", folder: "/workspace" });
      yield* provisioned();

      yield* (yield* VmRuntime).delete(vmId);
      assert.isFalse(fake.guestFiles(vmId).has(guestTranscript));
      const handle = yield* workspace.prepare({
        threadId,
        vmId,
        branch: "t3/vm-thread",
        folder: "/workspace",
      });
      assert.isTrue(handle.createdDisk);
      yield* provisioned();
      assert.isTrue(yield* fileSystem.exists(mirror));

      // Refused before the VM boots, so no disk is created for nothing.
      const branchless = ThreadId.make("thread-vm-no-branch");
      const error = yield* Effect.flip(
        workspace.prepare({
          threadId: branchless,
          vmId: VmId.make(branchless),
          branch: null,
          folder: "/workspace",
        }),
      );
      assert.equal(error._tag, "VmThreadNoBranchError");
      assert.deepEqual(
        (yield* fake.calls).filter((call) => call.vmId === VmId.make(branchless)),
        [],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("a VM whose disk may lack some of its history gets it again, and never replaces it", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const fake = yield* VmRuntimeFake.FakeVmRuntime;
    const workspace = yield* VmThreadWorkspace.VmThreadWorkspace;
    const saveHistory = yield* makeSaveCodexHistory;
    const sessions = path.join(baseDir, "vm", "mirrors", threadId, "codex", "sessions");
    const place = { threadId, vmId, branch: "t3/vm-thread", folder: "/workspace" };
    const copies = Effect.map(
      fake.calls,
      (calls) => calls.filter(({ type }) => type === "copyInDirectory").length,
    );
    yield* fileSystem.makeDirectory(sessions, { recursive: true });
    yield* fileSystem.writeFileString(path.join(sessions, "a.jsonl"), "whole");
    yield* fileSystem.writeFileString(path.join(sessions, "b.jsonl"), "whole");

    // As a restore left it that was cut off, on a disk from before the marker.
    yield* (yield* VmRuntime).ensure(vmId);
    fake.guestFiles(vmId).set("/home/agent/.codex/sessions/a.jsonl", new Uint8Array(1));
    yield* saveHistory(vmId);
    assert.deepEqual((yield* fileSystem.readDirectory(sessions)).toSorted(), [
      "a.jsonl",
      "b.jsonl",
    ]);
    assert.equal(yield* fileSystem.readFileString(path.join(sessions, "a.jsonl")), "whole");

    yield* workspace.prepare(place);
    assert.equal(yield* copies, 1);
    yield* workspace.prepare(place);
    assert.equal(yield* copies, 1);
    fake.guestFiles(vmId).set("/home/agent/.codex/sessions/c.jsonl", new Uint8Array(1));
    yield* saveHistory(vmId);
    assert.isTrue(yield* fileSystem.exists(path.join(sessions, "c.jsonl")));

    // A new disk has none of it until the next restore.
    yield* (yield* VmRuntime).delete(vmId);
    yield* workspace.boot(vmId);
    fake.guestFiles(vmId).set("/home/agent/.codex/sessions/d.jsonl", new Uint8Array(1));
    yield* saveHistory(vmId);
    assert.isTrue(yield* fileSystem.exists(path.join(sessions, "a.jsonl")));
  }).pipe(
    Effect.provide(
      VmThreadWorkspace.layer.pipe(
        Layer.provideMerge(
          // Its agents' folders are there, as after a restore that was cut off.
          VmRuntimeFake.layer({
            exec: () => ({ exitCode: 0, stdout: "claude\ncodex\n", stderr: "" }),
          }),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-workspace-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("a disk with a newer history gets only what it lacks, if that fits", () => {
  const folder = "/home/agent/.codex/sessions";
  let free = 1024 ** 3;
  let guest: Record<string, number> = { "a.jsonl": 9, "b.json": 1, "new.jsonl": 5 };
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const fake = yield* VmRuntimeFake.FakeVmRuntime;
    const workspace = yield* VmThreadWorkspace.VmThreadWorkspace;
    const mirror = path.join(baseDir, "vm", "mirrors", threadId);
    const hostPath = path.join(mirror, "codex", "sessions");
    const marker = path.join(mirror, ".restored");
    const place = { threadId, vmId, branch: "t3/vm-thread", folder: "/workspace" };
    const copied = Effect.map(fake.calls, (calls) =>
      calls.flatMap((call) => (call.type === "copyInDirectory" ? [call.files] : [])),
    );
    yield* fileSystem.makeDirectory(hostPath, { recursive: true });
    yield* fileSystem.writeFileString(path.join(hostPath, "a.jsonl"), "older");
    yield* fileSystem.writeFileString(path.join(hostPath, "b.json"), "longer");

    yield* workspace.prepare(place);
    assert.deepEqual(yield* copied, []);
    assert.isTrue(yield* fileSystem.exists(marker));

    guest = { "a.jsonl": 2, "b.json": 1 };
    yield* fileSystem.remove(marker);
    free = 1024 ** 2;
    const error = yield* Effect.flip(workspace.prepare(place));
    assert.equal(error._tag, "VmThreadTranscriptsError");
    assert.include(error.message, "until 65 MB are free");
    assert.deepEqual(yield* copied, []);
    assert.isFalse(yield* fileSystem.exists(marker));

    free = 1024 ** 3;
    yield* workspace.prepare(place);
    assert.deepEqual(yield* copied, [["a.jsonl"]]);
    assert.isTrue(yield* fileSystem.exists(marker));
  }).pipe(
    Effect.provide(
      VmThreadWorkspace.layer.pipe(
        Layer.provideMerge(
          VmRuntimeFake.layer({
            exec: ({ command }) => ({
              exitCode: 0,
              stdout: command.includes(folder)
                ? [
                    ` ${free}`,
                    folder,
                    ...Object.entries(guest).map(([name, size]) => `${size} ${folder}/${name}`),
                    "",
                  ].join("\0")
                : "codex\n",
              stderr: "",
            }),
          }),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-workspace-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});

it.effect("a new VM has no files to show until it has the thread's branch", () => {
  let clones = false;
  return Effect.gen(function* () {
    const workspace = yield* VmThreadWorkspace.VmThreadWorkspace;
    const runtime = yield* VmRuntime;
    const place = { threadId, vmId, branch: "t3/vm-thread", folder: "/workspace" };
    const unfinished = Stream.runHead(workspace.checkingOut(vmId)).pipe(
      Effect.map(Option.getOrThrow),
    );

    assert.isFalse(yield* unfinished);
    // The title can come first.
    yield* workspace.boot(vmId);
    assert.isTrue(yield* unfinished);
    assert.equal((yield* Effect.flip(workspace.prepare(place)))._tag, "VmThreadCloneError");
    assert.isTrue(yield* unfinished);
    // And a server that starts again finds the VM as it left it.
    const again = yield* Effect.provide(
      VmThreadWorkspace.VmThreadWorkspace,
      Layer.fresh(VmThreadWorkspace.layer),
    );
    assert.deepEqual(yield* Stream.runHead(again.checkingOut(vmId)), Option.some(true));
    assert.isTrue(yield* again.setupPending(vmId));
    clones = true;
    yield* workspace.prepare(place);
    assert.isFalse(yield* unfinished);
    // The project's action on creation still has to run there.
    assert.isTrue(yield* workspace.setupPending(vmId));
    yield* workspace.setupDone(vmId);

    // A VM that had its branch keeps its files, whatever goes wrong with Git later.
    yield* runtime.stop(vmId);
    clones = false;
    yield* Effect.flip(workspace.prepare(place));
    assert.isFalse(yield* unfinished);
    assert.isFalse(yield* workspace.setupPending(vmId));
  }).pipe(
    Effect.provide(
      VmThreadWorkspace.layer.pipe(
        Layer.provideMerge(
          VmRuntimeFake.layer({
            exec: () => ({ exitCode: clones ? 0 : 1, stdout: "", stderr: "" }),
          }),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-workspace-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );
});

it.effect("keeps a deleted thread's worktree while no branch has all of its work", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.make();
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-worktrees-" });
    const repository = path.join(root, "workspace");
    const folder = path.join(root, "worktree");
    const run = (command: string, args: ReadonlyArray<string>, cwd: string) =>
      runner.run({
        command,
        args,
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      });
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      run("git", ["-c", "commit.gpgsign=false", ...args], cwd);
    const remove = Effect.gen(function* () {
      const [command = "", ...args] = VmThreadWorkspace.removeWorktreeCommand(folder, repository);
      const { code } = yield* run(command, args, root);
      return { removed: !(yield* fileSystem.exists(folder)), code: Number(code) };
    });

    yield* fileSystem.makeDirectory(repository);
    yield* git(repository, "init", "--quiet", "--initial-branch=main");
    yield* git(repository, "commit", "--quiet", "--allow-empty", "-m", "initial");
    yield* git(repository, "worktree", "add", "--quiet", "-b", "task", folder);

    yield* fileSystem.writeFileString(path.join(folder, "file"), "work");
    yield* git(repository, "config", "status.showUntrackedFiles", "no");
    assert.deepEqual(yield* remove, { removed: false, code: 12 });

    yield* git(folder, "checkout", "--quiet", "--detach");
    yield* git(folder, "add", ".");
    yield* git(folder, "commit", "--quiet", "-m", "on no branch");
    assert.deepEqual(yield* remove, { removed: false, code: 11 });

    yield* git(folder, "checkout", "--quiet", "-B", "task");
    yield* git(folder, "bisect", "start");
    assert.deepEqual(yield* remove, { removed: false, code: 10 });

    yield* git(folder, "bisect", "reset");

    // Work that Git's own check doesn't see.
    const [file, nested] = [path.join(folder, "file"), path.join(folder, "nested")];
    for (const flag of ["assume-unchanged", "skip-worktree"]) {
      yield* git(folder, "update-index", `--${flag}`, "file");
      yield* fileSystem.writeFileString(file, "an edit");
      assert.deepEqual(yield* remove, { removed: false, code: 12 });
      yield* fileSystem.writeFileString(file, "work");
      yield* git(folder, "update-index", `--no-${flag}`, "file");
    }
    yield* fileSystem.writeFileString(path.join(folder, ".gitignore"), "nested");
    yield* git(folder, "add", ".");
    yield* git(folder, "commit", "--quiet", "-m", "ignore");
    yield* git(folder, "worktree", "add", "--quiet", "-b", "nested", nested);
    assert.deepEqual(yield* remove, { removed: false, code: 13 });
    yield* git(folder, "worktree", "remove", nested);

    yield* git(folder, "checkout", "--quiet", "--detach");
    yield* git(folder, "commit", "--quiet", "--allow-empty", "-m", "left behind");
    const left = (yield* git(folder, "rev-parse", "HEAD")).stdout.trim();
    yield* git(folder, "checkout", "--quiet", "task");
    assert.deepEqual(yield* remove, { removed: false, code: 11 });
    yield* git(folder, "branch", "found", left);

    // The other ways to leave a detached HEAD, which the reflog doesn't call a checkout from it.
    for (const [name, ...leave] of [
      ["rebased", "rebase", "--quiet", "main", "task"],
      ["orphaned", "checkout", "--quiet", "--orphan", "empty"],
    ] as const) {
      yield* git(folder, "checkout", "--quiet", "--detach");
      yield* git(folder, "commit", "--quiet", "--allow-empty", "-m", name);
      const commit = (yield* git(folder, "rev-parse", "HEAD")).stdout.trim();
      yield* git(folder, ...leave);
      if (name === "orphaned") {
        // Nor can a HEAD without a commit say what it left.
        assert.deepEqual(yield* remove, { removed: false, code: 1 });
        yield* git(folder, "commit", "--quiet", "-m", "first");
      }
      assert.deepEqual(yield* remove, { removed: false, code: 11 });
      yield* git(folder, "branch", name, commit);
    }
    yield* git(folder, "checkout", "--quiet", "task");

    // What an amend or a rebase replaced isn't work, nor is a file that a sparse checkout left out.
    yield* git(folder, "commit", "--quiet", "--amend", "-m", "reworded");
    yield* git(folder, "rebase", "--quiet", "--force-rebase", "HEAD~2");
    yield* git(folder, "rebase", "--quiet", "--force-rebase", "HEAD~2", "task");
    yield* git(folder, "update-index", "--skip-worktree", "file");
    yield* fileSystem.remove(file);
    assert.deepEqual(yield* remove, { removed: true, code: 0 });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("removing a worktree never makes a new disk for a VM that is being deleted", () =>
  Effect.gen(function* () {
    const workspace = yield* VmThreadWorkspace.VmThreadWorkspace;
    const kept = yield* workspace.removeWorktree({ vmId, folder: "/worktrees/task" });
    assert.isTrue(Option.isNone(kept));
  }).pipe(
    Effect.provide(
      VmThreadWorkspace.layer.pipe(
        Layer.provide(
          Layer.succeed(VmRuntime, {
            ...VmRuntime.defaultValue(),
            state: () => Stream.succeed({ vmId, status: "stopping" as const }),
            ensure: (id, options) =>
              options?.needs === "disk"
                ? Effect.fail(new VmNotRunningError({ vmId: id }))
                : Effect.die("made a new disk"),
          }),
        ),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-workspace-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
