/**
 * What a VM thread brings from the project folder: its checked-out commit, and its uncommitted files
 * as a commit on that one. It only reads the folder. The files are staged in a copy of the index, so
 * nothing in the repository changes but its objects and the refs that `VmBranches` keeps for the VM.
 */
import { type GitCommandError, VmLocalChangesProblem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

export const MAX_LOCAL_CHANGES_BYTES = 50 * 1024 * 1024;
const MAX_LISTED_FILES = 20;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
// Every file is read, on a disk that may be slow.
const SNAPSHOT_TIMEOUT_MS = 5 * 60_000;
const GITLINK = "160000";

const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

// Settings of the user's that would write beside their index, hide changes, or fail on line endings.
const PLAIN_CONFIG = [
  ["core.splitIndex", "false"],
  ["core.untrackedCache", "false"],
  ["core.safecrlf", "false"],
  ["submodule.recurse", "false"],
  ["status.showStash", "false"],
  ["advice.addEmbeddedRepo", "false"],
].flatMap(([key, value]) => ["-c", `${key}=${value}`]);

const listed = (files: ReadonlyArray<string>, count: number) => {
  const shown = files.map((file) => `"${file}"`).join(", ");
  return count > files.length ? `${shown} and ${count - files.length} more` : shown;
};

/** Why a launch can't bring the project folder's commits and files. */
export class VmLocalChangesError extends Schema.TaggedError<VmLocalChangesError>()(
  "VmLocalChangesError",
  {
    reason: Schema.Union([
      VmLocalChangesProblem.fields.reason,
      Schema.Literals(["moved", "remote-ahead", "vm-exists", "not-allowed", "not-provided"]),
    ]),
    branch: Schema.optional(Schema.String),
    files: Schema.optional(Schema.Array(Schema.String)),
    fileCount: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    const files = listed(this.files ?? [], this.fileCount ?? 0);
    switch (this.reason) {
      case "no-commit":
        return "The project folder has no commit to start a VM thread from. Commit something first.";
      case "detached":
        return "The project folder has no branch checked out, so a VM thread can't start from it. Check out a branch, or finish the rebase, then try again.";
      case "several-remotes":
        return "The project has several Git remotes and none is called origin, so F10 Code can't tell which commits are pushed. Name one of them origin.";
      case "conflicts":
        return `The project folder has unresolved merge conflicts, so a VM thread can't start from it. Resolve them first: ${files}`;
      case "submodules":
        return `Changes in submodules and other Git repositories inside the project folder can't go into a VM. Commit and push them there, or start without the folder's changes: ${files}`;
      case "lfs":
        return `Changed Git LFS files can't go into a VM. Push them first, or start without the folder's changes: ${files}`;
      case "too-big":
        return `The project folder's uncommitted files are over ${MAX_LOCAL_CHANGES_BYTES / 1024 / 1024} MiB, too much for a VM thread to bring. Commit and push, ignore or move the biggest: ${files}`;
      case "moved":
        return "The project folder has other commits or another branch checked out than when you chose to include its changes, so no thread was started. Check what it has now, then start again.";
      case "remote-ahead":
        return `The remote's "${this.branch}" has commits that the project folder doesn't. Pull them first, or start a new branch.`;
      case "vm-exists":
        return "This thread already has a VM, and the project folder's changes only go into a new one. Start a new thread to include them.";
      case "not-allowed":
        return "Only a person starting a VM thread can include the project folder's changes.";
      case "not-provided":
        return "This server runs no VM threads.";
    }
  }
}

const problemOf = (reason: VmLocalChangesProblem["reason"], files: ReadonlyArray<string> = []) => ({
  reason,
  files: files.slice(0, MAX_LISTED_FILES),
  fileCount: files.length,
});

interface Change {
  readonly path: string;
  readonly deleted: boolean;
}

/** `git status --porcelain=v2 -z --no-renames`, as the paths of each kind. */
export const parseStatus = (stdout: string) => {
  const changes: Array<Change> = [];
  const conflicts: Array<string> = [];
  const repositories: Array<string> = [];
  for (const entry of stdout.split("\0")) {
    const kind = entry[0];
    if (kind === "?") {
      const path = entry.slice(2);
      // Untracked files are listed one by one, so a folder here is a repository of its own.
      if (path.endsWith("/")) repositories.push(path.slice(0, -1));
      else changes.push({ path, deleted: false });
    } else if (kind === "u") {
      conflicts.push(entry.split(" ").slice(10).join(" "));
    } else if (kind === "1") {
      const fields = entry.split(" ");
      const path = fields.slice(8).join(" ");
      const isRepository =
        fields[2]?.startsWith("S") === true || fields.slice(3, 6).includes(GITLINK);
      if (isRepository) repositories.push(path);
      else changes.push({ path, deleted: fields[5] === "000000" });
    }
  }
  return { changes, conflicts, repositories };
};

export interface FolderState {
  readonly topLevel: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly uncommittedFiles: number;
  readonly problem?: VmLocalChangesProblem;
}

export const makeLocalChanges = Effect.fn("VmLocalChanges.make")(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const run = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: Partial<Pick<GitVcsDriver.ExecuteGitInput, "env" | "stdin" | "allowNonZeroExit">> = {},
  ) =>
    git
      .execute({
        operation: "VmLocalChanges",
        cwd,
        args: ["--no-optional-locks", ...PLAIN_CONFIG, ...args],
        timeoutMs: SNAPSHOT_TIMEOUT_MS,
        maxOutputBytes: MAX_OUTPUT_BYTES,
        ...options,
      })
      .pipe(Effect.map(({ stdout }) => stdout));
  const line = (...input: Parameters<typeof run>) =>
    run(...input).pipe(Effect.map((stdout) => stdout.replace(/\r?\n$/u, "")));

  const checkedOut = Effect.fnUntraced(function* (cwd: string) {
    const quietly = { allowNonZeroExit: true };
    const [head, branch] = yield* Effect.all(
      [
        line(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], quietly),
        line(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], quietly),
      ],
      { concurrency: "unbounded" },
    );
    return { head: head || null, branch: branch || null };
  });

  /** Why these files can't go into a VM as they are, if they can't. */
  const checkFiles = Effect.fnUntraced(function* (
    topLevel: string,
    files: ReadonlyArray<{ readonly path: string; readonly size: number }>,
  ) {
    if (files.length === 0) return undefined;
    const attributes = (yield* run(topLevel, ["check-attr", "-z", "--stdin", "filter"], {
      stdin: files.map((file) => `${file.path}\0`).join(""),
    })).split("\0");
    const lfs = files.flatMap((file, index) =>
      attributes[index * 3 + 2] === "lfs" ? [file.path] : [],
    );
    if (lfs.length > 0) return problemOf("lfs", lfs);
    if (files.reduce((total, { size }) => total + size, 0) > MAX_LOCAL_CHANGES_BYTES) {
      const biggest = files.toSorted((left, right) => right.size - left.size).slice(0, 5);
      return problemOf(
        "too-big",
        biggest.map((file) => file.path),
      );
    }
    return undefined;
  });

  const sizeOf = (file: string) =>
    fileSystem.readLink(file).pipe(
      Effect.map((target) => target.length),
      Effect.catch(() => fileSystem.stat(file).pipe(Effect.map((info) => Number(info.size)))),
      // Gone meanwhile, or unreadable, which Git says more about.
      Effect.orElseSucceed(() => 0),
    );

  /** What the folder has, and what stands in the way of bringing it into a VM. */
  const inspect = Effect.fn("VmLocalChanges.inspect")(function* (
    cwd: string,
  ): Effect.fn.Return<FolderState, GitCommandError> {
    const [topLevel, at, status] = yield* Effect.all(
      [
        line(cwd, ["rev-parse", "--show-toplevel"]),
        checkedOut(cwd),
        run(cwd, [
          "status",
          "--porcelain=v2",
          "-z",
          "--no-renames",
          "--untracked-files=all",
          "--ignore-submodules=none",
        ]),
      ],
      { concurrency: "unbounded" },
    );
    const { changes, conflicts, repositories } = parseStatus(status);
    const uncommittedFiles = changes.length + conflicts.length + repositories.length;
    const found = { topLevel, ...at, uncommittedFiles };
    if (at.head === null) return { ...found, problem: problemOf("no-commit") };
    if (at.branch === null) return { ...found, problem: problemOf("detached") };
    if (conflicts.length > 0) return { ...found, problem: problemOf("conflicts", conflicts) };
    if (repositories.length > 0) {
      return { ...found, problem: problemOf("submodules", repositories) };
    }
    const files = yield* Effect.forEach(
      changes.filter(({ deleted }) => !deleted),
      ({ path: file }) =>
        sizeOf(path.join(topLevel, file)).pipe(Effect.map((size) => ({ path: file, size }))),
      { concurrency: 16 },
    );
    const problem = yield* checkFiles(topLevel, files);
    return problem === undefined ? found : { ...found, problem };
  });

  /** The folder's files as a commit on `head`; undefined when they are the commit's. */
  const snapshot = Effect.fn("VmLocalChanges.snapshot")(function* (topLevel: string, head: string) {
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-changes-" });
    const index = path.join(directory, "index");
    const userIndex = yield* line(topLevel, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
    ]);
    const info = yield* fileSystem.stat(userIndex).pipe(Effect.option);
    if (Option.isSome(info)) {
      yield* fileSystem.copyFile(userIndex, index);
      const modified = Option.getOrUndefined(info.value.mtime);
      if (modified !== undefined) {
        // Git rereads files as new as their index. In a newer copy it would miss their last edit.
        const seconds = (modified.getTime() - 1) / 1000;
        yield* fileSystem.utimes(index, seconds, seconds);
      }
    }
    const env = { ...IDENTITY, GIT_INDEX_FILE: index };
    yield* run(topLevel, ["add", "--all", "--", ":/"], { env });
    const tree = yield* line(topLevel, ["write-tree"], { env });
    if (tree === (yield* line(topLevel, ["rev-parse", `${head}^{tree}`]))) return undefined;
    // By what was staged: a file can have changed since `inspect` looked.
    const entries = (yield* run(topLevel, [
      "diff-tree",
      "-r",
      "-z",
      "--no-renames",
      head,
      tree,
    ])).split("\0");
    const files: Array<{ readonly path: string; readonly blob: string }> = [];
    const repositories: Array<string> = [];
    for (let at = 0; at + 1 < entries.length; at += 2) {
      const [from = "", to = "", , blob = ""] = entries[at]!.slice(1).split(" ");
      const file = entries[at + 1]!;
      if (from === GITLINK || to === GITLINK) repositories.push(file);
      else if (to !== "000000") files.push({ path: file, blob });
    }
    if (repositories.length > 0) {
      return yield* new VmLocalChangesError(problemOf("submodules", repositories));
    }
    const sizes = (yield* run(topLevel, ["cat-file", "--batch-check=%(objectsize)"], {
      stdin: files.map(({ blob }) => `${blob}\n`).join(""),
    })).split("\n");
    const problem = yield* checkFiles(
      topLevel,
      files.map((file, at) => ({ path: file.path, size: Number(sizes[at]) || 0 })),
    );
    if (problem !== undefined) return yield* new VmLocalChangesError(problem);
    return yield* line(
      topLevel,
      ["commit-tree", tree, "-p", head, "-m", "Uncommitted changes of the project folder"],
      { env },
    );
  }, Effect.scoped);

  /** The folder's commit, still the one the user was shown, and its files as a commit on it. */
  const capture = Effect.fn("VmLocalChanges.capture")(function* (
    cwd: string,
    shown: { readonly head: string; readonly branch: string },
  ) {
    const folder = yield* inspect(cwd);
    const moved = (at: { readonly head: string | null; readonly branch: string | null }) =>
      at.head !== shown.head || at.branch !== shown.branch;
    if (moved(folder)) return yield* new VmLocalChangesError({ reason: "moved" });
    if (folder.problem !== undefined) return yield* new VmLocalChangesError(folder.problem);
    const changes = yield* snapshot(folder.topLevel, shown.head);
    // A commit or checkout meanwhile would mix two commits' files.
    if (moved(yield* checkedOut(cwd))) return yield* new VmLocalChangesError({ reason: "moved" });
    return { commit: shown.head, changes };
  });

  return { inspect, capture };
});
