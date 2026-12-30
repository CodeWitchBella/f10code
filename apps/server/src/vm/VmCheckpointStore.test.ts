import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { VmId } from "@t3tools/contracts/vm";
import { type VmHandle, VmNotRunningError, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { hostGuest } from "../../testkit/hostGuest.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import { parseTurnDiffFilesFromNumstat } from "../checkpointing/Diffs.ts";
import * as VmCheckpointStore from "./VmCheckpointStore.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";

const threadId = ThreadId.make("thread-vm-checkpoints");
// Works in the VM of another thread.
const vmId = VmId.make("thread-vm-of-another");
const vmThread = { id: threadId, isolation: "vm", vmId } as OrchestrationV2AppThread;
const guestCwd = VmCheckpointStore.vmCheckpointCwd(threadId);
const ref = (ordinal: number) =>
  CheckpointRef.make(`refs/t3/orchestration-v2/checkpoints/test/ordinal/${ordinal}`);

const gitEnv = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

it.effect("keeps a VM thread's checkpoints in its guest workspace", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-checkpoints-" });
    const runner = yield* ProcessRunner.make();
    const git = (...args: ReadonlyArray<string>) =>
      runner
        .run({
          command: "git",
          args: ["-c", "commit.gpgsign=false", ...args],
          cwd: workspace,
          env: { ...process.env, ...gitEnv },
        })
        .pipe(Effect.map((result) => result.stdout));
    const read = (file: string) => fileSystem.readFileString(path.join(workspace, file));
    const write = (file: string, text: string) =>
      fileSystem.writeFileString(path.join(workspace, file), text);
    yield* git("init", "--quiet", "--initial-branch=main");
    yield* write("a.txt", "original\n");
    yield* write(".gitignore", "*.log\n");
    yield* git("add", ".");
    yield* git("commit", "--quiet", "-m", "initial");

    let disk: "running" | "absent" = "running";
    let ensured = 0;
    let deleting = false;
    let flood = false;
    const guest = hostGuest(runner, vmId, workspace);
    const handle: VmHandle = {
      ...guest,
      spawn: (input) =>
        Effect.map(guest.spawn(input), (child) =>
          flood && input.command.includes("diff")
            ? { ...child, stdout: Stream.make(new Uint8Array(6 * 1024 * 1024).fill(97)) }
            : child,
        ),
    };
    const store = yield* VmCheckpointStore.make.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(CheckpointStore.CheckpointStore)({
            isGitRepository: (cwd) => Effect.succeed(cwd === "/host"),
          }),
          Layer.succeed(VmRuntime, {
            ...VmRuntime.defaultValue(),
            ensure: (id, options) =>
              deleting
                ? Effect.fail(new VmNotRunningError({ vmId: id }))
                : options?.needs !== "disk"
                  ? Effect.die("reading a checkpoint may make a disk")
                  : id === vmId
                    ? Effect.sync(() => (ensured++, handle))
                    : Effect.die(`VM ${id}`),
            state: (id) => Stream.make({ status: id === vmId ? disk : ("absent" as const) }),
          }),
          Layer.mock(ProjectionStoreV2)({
            getThread: () => Effect.succeed(vmThread),
            findThread: () => Effect.succeed(vmThread),
          }),
          Layer.succeed(VmThreadWorkspace, {
            prepare: (input) =>
              input.vmId === vmId ? Effect.succeed(handle) : Effect.die(`VM ${input.vmId}`),
            boot: () => Effect.die("nothing here boots a VM alone"),
            removeWorktree: () => Effect.succeedNone,
            checkingOut: () => Stream.succeed(false),
            setupPending: () => Effect.succeed(false),
            setupDone: () => Effect.void,
          }),
        ),
      ),
    );

    // Every other folder stays with the host's store.
    assert.isTrue(yield* store.isGitRepository("/host"));
    assert.isTrue(yield* store.isGitRepository(guestCwd));

    assert.isNull(yield* store.captureCheckpoint({ cwd: guestCwd, checkpointRef: ref(0) }));
    yield* write("a.txt", "changed\n");
    yield* write("new.txt", "new\n");
    yield* write("build.log", "ignored\n");
    const range = yield* store.captureCheckpoint({
      cwd: guestCwd,
      checkpointRef: ref(1),
      previousCheckpointRef: ref(0),
    });
    assert.isFalse(range?.unchanged);
    // A capture stages a scratch index, never the user's.
    assert.equal(yield* git("status", "--porcelain"), " M a.txt\n?? new.txt\n");

    const comparison = {
      cwd: guestCwd,
      fromCheckpointRef: ref(0),
      toCheckpointRef: ref(1),
      ignoreWhitespace: false,
    };
    const numstat = yield* store.diffCheckpoints({ ...comparison, format: "numstat" });
    assert.deepEqual(
      parseTurnDiffFilesFromNumstat(numstat).map((file) => file.path),
      ["a.txt", "new.txt"],
    );
    assert.include(yield* store.diffCheckpoints(comparison), "+changed");
    // Past the limit the patch is cut there, so the caller can tell it was truncated.
    assert.lengthOf(yield* store.diffCheckpoints({ ...comparison, maxOutputBytes: 100 }), 100);

    assert.isTrue(yield* store.restoreCheckpoint({ cwd: guestCwd, checkpointRef: ref(0) }));
    assert.equal(yield* read("a.txt"), "original\n");
    assert.isFalse(yield* fileSystem.exists(path.join(workspace, "new.txt")));
    assert.isTrue(yield* fileSystem.exists(path.join(workspace, "build.log")));
    assert.equal(yield* git("status", "--porcelain"), "");

    assert.isTrue(
      yield* store.copyCheckpointRef({
        cwd: guestCwd,
        fromCheckpointRef: ref(1),
        toCheckpointRef: ref(2),
      }),
    );
    yield* store.deleteCheckpointRefs({ cwd: guestCwd, checkpointRefs: [ref(1), ref(2)] });
    assert.isFalse(yield* store.hasCheckpointRef({ cwd: guestCwd, checkpointRef: ref(1) }));
    assert.isTrue(yield* store.hasCheckpointRef({ cwd: guestCwd, checkpointRef: ref(0) }));
    assert.isFalse(yield* store.restoreCheckpoint({ cwd: guestCwd, checkpointRef: ref(1) }));

    // A turn pulls a commit someone else made, commits its own work and edits a file: the pulled
    // file isn't the turn's.
    const other = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-upstream-" });
    yield* git("clone", "--quiet", workspace, other);
    yield* fileSystem.writeFileString(path.join(other, "pulled.txt"), "upstream\n");
    yield* git("-C", other, "add", ".");
    yield* git("remote", "add", "origin", other);
    yield* git("fetch", "--quiet", "origin");
    yield* store.captureCheckpoint({ cwd: guestCwd, checkpointRef: ref(3) });
    yield* git("-C", other, "commit", "--quiet", "-m", "upstream");
    yield* write("own.txt", "own\n");
    yield* git("add", "own.txt");
    yield* git("commit", "--quiet", "-m", "own");
    yield* git("pull", "--quiet", "--no-rebase", "--no-edit", "origin", "main");
    yield* write("a.txt", "edited\n");
    const pulled = {
      cwd: guestCwd,
      fromCheckpointRef: ref(3),
      toCheckpointRef: ref(4),
      ignoreWhitespace: false,
    };
    const pulledRange = yield* store.captureCheckpoint({
      cwd: guestCwd,
      checkpointRef: ref(4),
      previousCheckpointRef: ref(3),
    });
    assert.include(yield* store.diffCheckpoints(pulled), "pulled.txt");
    for (const range of [pulledRange ?? undefined, undefined]) {
      assert.deepEqual(
        yield* store.listAuthoredPaths({ ...pulled, ...(range === undefined ? {} : { range }) }),
        new Set(["a.txt", "own.txt"]),
      );
    }

    // Two answers that fit alone but not together fail the lookup, so every change counts. A
    // defect would cost the turn its checkpoint.
    flood = true;
    assert.equal(
      (yield* Effect.flip(store.listAuthoredPaths(pulled)))._tag,
      "VcsProcessOutputLimitError",
    );
    flood = false;

    // A delete that finishes while a read waits for the VM.
    deleting = true;
    assert.isFalse(yield* store.hasCheckpointRef({ cwd: guestCwd, checkpointRef: ref(0) }));
    deleting = false;

    // Delete VM took the checkpoints with the disk; reading them never makes a new one.
    disk = "absent";
    const ensuredBefore = ensured;
    assert.isFalse(yield* store.hasCheckpointRef({ cwd: guestCwd, checkpointRef: ref(0) }));
    assert.isFalse(yield* store.restoreCheckpoint({ cwd: guestCwd, checkpointRef: ref(0) }));
    const unavailable = yield* Effect.flip(store.diffCheckpoints(comparison));
    assert.equal(unavailable._tag, "VcsProcessExitError");
    assert.equal(ensured, ensuredBefore);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
