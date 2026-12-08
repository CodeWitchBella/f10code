/**
 * A VM thread's turn checkpoints, kept in its guest's repository: the guest's files never come
 * out. VM checkpoint scopes reach this store through a folder key no host path matches. The guest
 * may lie about its own checkpoints, so its output is bounded and parsed strictly.
 */
import {
  type CheckpointRef,
  ThreadId,
  VcsProcessExitError,
  VcsProcessOutputLimitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import { type VmHandle, VmRepositorySource, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES, type VcsCheckpointRange } from "../vcs/VcsDriver.ts";
import { PATCH_RENDER_PREFIX_ARGS } from "../vcs/GitVcsDriverCore.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";

const FOLDER_KEY_PREFIX = "vm-thread:";

/** The checkpoint folder of a VM thread: its guest's workspace, as the checkpoint store's `cwd`. */
export const vmCheckpointCwd = (threadId: ThreadId): string => `${FOLDER_KEY_PREFIX}${threadId}`;

/** A VM thread's checkpoint scope, pointed at its guest. Never persisted: callers map per call. */
export const vmCheckpointScope = <Scope extends { readonly cwd: string }>(
  scope: Scope,
  threadId: ThreadId,
): Scope => ({ ...scope, cwd: vmCheckpointCwd(threadId) });

const guestThread = (cwd: string): ThreadId | undefined =>
  cwd.startsWith(FOLDER_KEY_PREFIX)
    ? ThreadId.make(cwd.slice(FOLDER_KEY_PREFIX.length))
    : undefined;

const GIT_ENV = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
};

const COMMAND_TIMEOUT = Duration.seconds(30);
// One command stages the whole workspace, where the host spends one timeout per Git step.
const CAPTURE_TIMEOUT = Duration.seconds(120);
const SMALL_OUTPUT_BYTES = 64 * 1024;
const STDERR_BYTES = 16 * 1024;

// The checkpoint is the workspace as a commit on HEAD, staged in a scratch index that starts
// as a copy of the real one, so unchanged files keep their stat data and are not hashed again.
const CAPTURE_SCRIPT = `set -e
git_dir=$(git rev-parse --absolute-git-dir)
index=$(mktemp "$git_dir/t3-checkpoint-index-XXXXXX")
trap 'rm -f "$index" "$index.lock"' EXIT
if [ -f "$git_dir/index" ]; then cp "$git_dir/index" "$index"; else rm -f "$index"; fi
head=$(git rev-parse --verify --quiet 'HEAD^{commit}') || head=
GIT_INDEX_FILE=$index git -c core.fsmonitor=false -c core.splitIndex=false -c core.safecrlf=false add -A -- . >&2
tree=$(GIT_INDEX_FILE=$index git write-tree)
commit=$(git commit-tree "$tree" \${head:+-p "$head"} -m "t3 checkpoint ref=$1")
git update-ref "$1" "$commit"
echo "to $commit $tree $head"
if [ -n "$2" ]; then
  previous=$(git -c log.showSignature=false log --no-walk --format='%H %T %ct %P' "$2^{commit}" 2>/dev/null) || previous=
  [ -z "$previous" ] || echo "from $previous"
fi
`;

const HAS_REF_SCRIPT = `git rev-parse --verify --quiet "$1^{commit}" >/dev/null`;

const COPY_REF_SCRIPT = `commit=$(git rev-parse --verify --quiet "$1^{commit}") || exit 3
git update-ref "$2" "$commit" "" 2>/dev/null || git rev-parse --verify --quiet "$2^{commit}" >/dev/null
`;

// As on the host: the snapshot's files, then untracked ones removed (again while a removed
// .gitignore exposes more), then the index back on HEAD so the files read as uncommitted.
const RESTORE_SCRIPT = `set -e
commit=$(git rev-parse --verify --quiet "$1^{commit}") || exit 3
if [ -n "$(git ls-files --cached --with-tree="$commit" -- . | head -c 1)" ]; then
  git restore --source "$commit" --worktree --staged --ignore-skip-worktree-bits -- .
fi
pass=0
while out=$(git clean -fd -- .) && [ -n "$out" ] && [ "$pass" -lt 4 ]; do pass=$((pass + 1)); done
if [ -n "$(git clean -dn -- .)" ]; then
  git reset --quiet -- .
  echo "Could not clean the checkpoint workspace: untracked files remain." >&2
  exit 1
fi
git reset --quiet -- .
`;

const DELETE_REFS_SCRIPT = `set -e
for ref; do
  if git rev-parse --verify --quiet "$ref" >/dev/null; then git update-ref -d "$ref"; fi
done
`;

const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const EPOCH_SECONDS = /^\d{1,12}$/;

/** The range a capture printed, or null when its previous checkpoint was absent. */
const parseCaptureOutput = (stdout: string): VcsCheckpointRange | null | undefined => {
  let to: { commit: string; tree: string; head: string } | undefined;
  let from: { commit: string; tree: string; capturedAt: string; head: string } | undefined;
  for (const line of stdout.split("\n")) {
    const [kind, ...fields] = line.split(" ");
    if (kind === "to") {
      const [commit = "", tree = "", head = ""] = fields;
      if (!OID.test(commit) || !OID.test(tree) || (head !== "" && !OID.test(head))) return;
      to = { commit, tree, head };
    } else if (kind === "from") {
      const [commit = "", tree = "", capturedAt = "", head = ""] = fields;
      if (!OID.test(commit) || !OID.test(tree) || !EPOCH_SECONDS.test(capturedAt)) return;
      if (head !== "" && !OID.test(head)) return;
      from = { commit, tree, capturedAt, head };
    }
  }
  if (to === undefined) return;
  if (from === undefined) return null;
  return {
    from: from.commit,
    to: to.commit,
    fromCapturedAt: from.capturedAt,
    startHead: from.head,
    endHead: to.head,
    unchanged: from.tree === to.tree,
  };
};

interface GuestResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  /** Stdout passed `maxOutputBytes`; the command was stopped and `stdout` holds the first bytes. */
  readonly truncated: boolean;
}

const decode = (chunks: ReadonlyArray<Uint8Array>) => {
  const decoder = new TextDecoder();
  return chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
};

/** @internal */
export const make = Effect.gen(function* () {
  const host = yield* CheckpointStore.CheckpointStore;
  const runtime = yield* VmRuntime;
  const workspace = yield* VmThreadWorkspace;
  const repositorySource = yield* VmRepositorySource;

  const spawnFailure = (operation: string, cwd: string) => (cause: unknown) =>
    new VcsProcessSpawnError({ operation, command: "git", cwd, cause });

  // The turn's own work may run before the session that provisions the guest has: prepare it.
  const preparedGuest = (threadId: ThreadId, operation: string) =>
    repositorySource(threadId).pipe(
      Effect.flatMap((repository) =>
        workspace.prepare({ threadId, branch: repository?.branch ?? null }),
      ),
      Effect.mapError(spawnFailure(operation, vmCheckpointCwd(threadId))),
    );

  // Reading never makes a disk: a deleted one took the thread's checkpoints with it.
  const existingGuest = Effect.fn("VmCheckpointStore.existingGuest")(
    function* (threadId: ThreadId, _operation: string) {
      const state = yield* Stream.runHead(runtime.state(threadId));
      if (Option.isNone(state) || state.value.status === "absent") return Option.none<VmHandle>();
      return Option.some(yield* runtime.ensure(threadId));
    },
    (effect, threadId, operation) =>
      effect.pipe(Effect.mapError(spawnFailure(operation, vmCheckpointCwd(threadId)))),
  );

  const run = Effect.fn("VmCheckpointStore.run")(function* (
    handle: VmHandle,
    input: {
      readonly operation: string;
      readonly command: ReadonlyArray<string>;
      readonly maxOutputBytes?: number;
      readonly timeout?: Duration.Duration;
    },
  ) {
    const cwd = vmCheckpointCwd(handle.threadId);
    const limit = input.maxOutputBytes ?? SMALL_OUTPUT_BYTES;
    const timeout = input.timeout ?? COMMAND_TIMEOUT;
    return yield* Effect.gen(function* () {
      const child = yield* handle.spawn({ command: input.command, env: GIT_ENV });
      const stderr = yield* child.stderr.pipe(
        Stream.runFold(
          () => [] as Uint8Array[],
          (chunks, chunk) => {
            const size = chunks.reduce((total, kept) => total + kept.length, 0);
            if (size < STDERR_BYTES) chunks.push(chunk.subarray(0, STDERR_BYTES - size));
            return chunks;
          },
        ),
        Effect.forkScoped,
      );
      const stdout: Uint8Array[] = [];
      let size = 0;
      let truncated = false;
      yield* Stream.runForEachWhile(child.stdout, (chunk) =>
        Effect.sync(() => {
          const room = limit - size;
          if (chunk.length > room) {
            stdout.push(chunk.subarray(0, room));
            size = limit;
            truncated = true;
            return false;
          }
          stdout.push(chunk);
          size += chunk.length;
          return true;
        }),
      );
      // Closing the scope ends a command stopped mid-output.
      if (truncated) return { exitCode: -1, stdout: decode(stdout), stderr: "", truncated };
      const exitCode = yield* child.exitCode;
      return {
        exitCode,
        stdout: decode(stdout),
        stderr: decode(yield* Fiber.join(stderr)),
        truncated,
      } satisfies GuestResult;
    }).pipe(
      Effect.scoped,
      Effect.mapError(spawnFailure(input.operation, cwd)),
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(
            new VcsProcessTimeoutError({
              operation: input.operation,
              command: "git",
              cwd,
              timeoutMs: Duration.toMillis(timeout),
            }),
          ),
      }),
    );
  });

  const script = (body: string, ...args: ReadonlyArray<string>) => [
    "/bin/sh",
    "-c",
    body,
    "sh",
    ...args,
  ];

  const exitFailure = (operation: string, cwd: string, result: GuestResult, fallback: string) =>
    new VcsProcessExitError({
      operation,
      command: "git",
      cwd,
      exitCode: result.exitCode,
      detail: result.stderr.trim() || fallback,
    });

  const isGitRepository = Effect.fn("VmCheckpointStore.isGitRepository")(function* (
    threadId: ThreadId,
  ) {
    const operation = "VmCheckpointStore.isGitRepository";
    const handle = yield* preparedGuest(threadId, operation);
    const result = yield* run(handle, {
      operation,
      command: ["git", "rev-parse", "--is-inside-work-tree"],
    });
    return result.exitCode === 0 && result.stdout.trim() === "true";
  });

  const captureCheckpoint = Effect.fn("VmCheckpointStore.captureCheckpoint")(function* (
    threadId: ThreadId,
    input: CheckpointStore.CaptureCheckpointInput,
  ) {
    const operation = "VmCheckpointStore.captureCheckpoint";
    const handle = yield* preparedGuest(threadId, operation);
    const result = yield* run(handle, {
      operation,
      command: script(CAPTURE_SCRIPT, input.checkpointRef, input.previousCheckpointRef ?? ""),
      timeout: CAPTURE_TIMEOUT,
    });
    const range = result.exitCode === 0 ? parseCaptureOutput(result.stdout) : undefined;
    if (range === undefined) {
      return yield* exitFailure(operation, input.cwd, result, "The guest's checkpoint failed.");
    }
    return range;
  });

  const hasCheckpointRef = Effect.fn("VmCheckpointStore.hasCheckpointRef")(function* (
    threadId: ThreadId,
    input: { readonly cwd: string; readonly checkpointRef: CheckpointRef },
  ) {
    const operation = "VmCheckpointStore.hasCheckpointRef";
    const handle = yield* existingGuest(threadId, operation);
    if (Option.isNone(handle)) return false;
    const result = yield* run(handle.value, {
      operation,
      command: script(HAS_REF_SCRIPT, input.checkpointRef),
    });
    if (result.exitCode === 0 || result.exitCode === 1) return result.exitCode === 0;
    return yield* exitFailure(
      operation,
      input.cwd,
      result,
      "The guest's checkpoint lookup failed.",
    );
  });

  const copyCheckpointRef = Effect.fn("VmCheckpointStore.copyCheckpointRef")(function* (
    threadId: ThreadId,
    input: Parameters<CheckpointStore.CheckpointStore["Service"]["copyCheckpointRef"]>[0],
  ) {
    const operation = "VmCheckpointStore.copyCheckpointRef";
    const handle = yield* existingGuest(threadId, operation);
    if (Option.isNone(handle)) return false;
    const result = yield* run(handle.value, {
      operation,
      command: script(COPY_REF_SCRIPT, input.fromCheckpointRef, input.toCheckpointRef),
    });
    if (result.exitCode === 0 || result.exitCode === 3) return result.exitCode === 0;
    return yield* exitFailure(operation, input.cwd, result, "The guest's checkpoint copy failed.");
  });

  const restoreCheckpoint = Effect.fn("VmCheckpointStore.restoreCheckpoint")(function* (
    threadId: ThreadId,
    input: CheckpointStore.RestoreCheckpointInput,
  ) {
    const operation = "VmCheckpointStore.restoreCheckpoint";
    const handle = yield* existingGuest(threadId, operation);
    if (Option.isNone(handle)) return false;
    const result = yield* run(handle.value, {
      operation,
      command: script(RESTORE_SCRIPT, input.checkpointRef),
      timeout: CAPTURE_TIMEOUT,
    });
    if (result.exitCode === 0 || result.exitCode === 3) return result.exitCode === 0;
    return yield* exitFailure(
      operation,
      input.cwd,
      result,
      "The guest's checkpoint restore failed.",
    );
  });

  const diffCheckpoints = Effect.fn("VmCheckpointStore.diffCheckpoints")(function* (
    threadId: ThreadId,
    input: CheckpointStore.DiffCheckpointsInput,
  ) {
    const operation = "VmCheckpointStore.diffCheckpoints";
    if (input.filePaths?.length === 0) return "";
    const unavailable = new VcsProcessExitError({
      operation,
      command: "git diff",
      cwd: input.cwd,
      exitCode: 1,
      detail: "Checkpoint ref is unavailable for diff operation.",
    });
    const handle = yield* existingGuest(threadId, operation);
    if (Option.isNone(handle)) return yield* unavailable;
    const numstat = input.format === "numstat";
    const maxOutputBytes = input.maxOutputBytes ?? CHECKPOINT_DIFF_MAX_OUTPUT_BYTES;
    const result = yield* run(handle.value, {
      operation,
      command: [
        "git",
        "-c",
        "diff.relative=false",
        "-c",
        "diff.suppressBlankEmpty=false",
        "diff",
        ...(numstat ? ["--numstat", "-z"] : ["--patch"]),
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
        ...PATCH_RENDER_PREFIX_ARGS,
        ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
        `${input.range?.from ?? input.fromCheckpointRef}^{commit}`,
        `${input.range?.to ?? input.toCheckpointRef}^{commit}`,
        ...(input.filePaths === undefined
          ? []
          : ["--", ...input.filePaths.map((file) => `:(top,literal)${file}`)]),
      ],
      maxOutputBytes,
    });
    if (result.truncated) {
      if (!numstat) return result.stdout;
      return yield* new VcsProcessOutputLimitError({
        operation,
        command: "git diff",
        cwd: input.cwd,
        stream: "stdout",
        maxBytes: maxOutputBytes,
        observedBytes: maxOutputBytes + 1,
      });
    }
    if (result.exitCode !== 0) {
      return yield* exitFailure(
        operation,
        input.cwd,
        result,
        "Checkpoint ref is unavailable for diff operation.",
      );
    }
    return result.stdout;
  });

  const deleteCheckpointRefs = Effect.fn("VmCheckpointStore.deleteCheckpointRefs")(function* (
    threadId: ThreadId,
    input: CheckpointStore.DeleteCheckpointRefsInput,
  ) {
    const operation = "VmCheckpointStore.deleteCheckpointRefs";
    if (input.checkpointRefs.length === 0) return;
    const handle = yield* existingGuest(threadId, operation);
    if (Option.isNone(handle)) return;
    const result = yield* run(handle.value, {
      operation,
      command: script(DELETE_REFS_SCRIPT, ...input.checkpointRefs),
    });
    if (result.exitCode !== 0) {
      return yield* exitFailure(
        operation,
        input.cwd,
        result,
        "The guest's checkpoint cleanup failed.",
      );
    }
  });

  const routed = <I extends { readonly cwd: string }, A, E1, E2>(
    onHost: (input: I) => Effect.Effect<A, E1>,
    onGuest: (threadId: ThreadId, input: I) => Effect.Effect<A, E2>,
  ) =>
    Effect.fnUntraced(function* (input: I) {
      const threadId = guestThread(input.cwd);
      return threadId === undefined ? yield* onHost(input) : yield* onGuest(threadId, input);
    });
  const routedCwd = <A, E1, E2>(
    onHost: (cwd: string) => Effect.Effect<A, E1>,
    onGuest: (threadId: ThreadId) => Effect.Effect<A, E2>,
  ) =>
    Effect.fnUntraced(function* (cwd: string) {
      const threadId = guestThread(cwd);
      return threadId === undefined ? yield* onHost(cwd) : yield* onGuest(threadId);
    });

  return CheckpointStore.CheckpointStore.of({
    isGitRepository: routedCwd(host.isGitRepository, isGitRepository),
    captureCheckpoint: routed(host.captureCheckpoint, captureCheckpoint),
    // A guest capture always stages the workspace; there is no cheaper path to offer.
    resolveCleanHead: routedCwd(host.resolveCleanHead, () => Effect.succeed(null)),
    captureHeadCheckpoint: routed(host.captureHeadCheckpoint, () =>
      Effect.fail(
        new VcsUnsupportedOperationError({
          operation: "VmCheckpointStore.captureHeadCheckpoint",
          kind: "git",
          detail: "A VM thread's checkpoints always stage the workspace.",
        }),
      ),
    ),
    hasCheckpointRef: routed(host.hasCheckpointRef, hasCheckpointRef),
    copyCheckpointRef: routed(host.copyCheckpointRef, copyCheckpointRef),
    copyCheckpointRefIfUnchanged: routed(host.copyCheckpointRefIfUnchanged, () =>
      Effect.succeed(false),
    ),
    restoreCheckpoint: routed(host.restoreCheckpoint, restoreCheckpoint),
    diffCheckpoints: routed(host.diffCheckpoints, diffCheckpoints),
    // Without the host's import detection, every change in a turn counts as the turn's own.
    listAuthoredPaths: routed(host.listAuthoredPaths, () => Effect.succeed(null)),
    deleteCheckpointRefs: routed(host.deleteCheckpointRefs, deleteCheckpointRefs),
  });
});

/** Wraps the host's checkpoint store; provide that one to it. */
export const layer = Layer.effect(CheckpointStore.CheckpointStore, make);
