/**
 * What a VM thread brings from the project folder: its checked-out commit, and its uncommitted files
 * as a commit on that one. It only reads the folder. The files are staged in a copy of the index, so
 * nothing in the repository changes but its objects and the refs that `VmBranches` keeps for the VM.
 */
import {
  type GitCommandError,
  type VcsVmLocalChangesResult,
  VmLocalChangesProblem,
} from "@t3tools/contracts/git";
import type { OrchestrationV2LaunchLocalChanges } from "@t3tools/contracts/orchestrationV2";
import { shownPath } from "@t3tools/shared/hostPath";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { branchNameFromHeadRef } from "../vcs/gitRefs.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const MAX_LOCAL_CHANGES_BYTES = 50 * 1024 * 1024;
const MAX_LISTED_FILES = 20;
const MAX_NEW_FILE_NAMES = 5;
const MAX_REMEMBERED_FOLDERS = 8;
const MAX_REMEMBERED_FILES = 10_000;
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
  const shown = files.map((file) => `"${shownPath(file)}"`).join(", ");
  return count > files.length ? `${shown} and ${count - files.length} more` : shown;
};

/** Why a launch can't bring the project folder's commits and files. */
export class VmLocalChangesError extends Schema.TaggedError<VmLocalChangesError>()(
  "VmLocalChangesError",
  {
    reason: Schema.Union([
      VmLocalChangesProblem.fields.reason,
      Schema.Literals([
        "moved",
        "files-changed",
        "remote-ahead",
        "vm-exists",
        "not-allowed",
        "not-provided",
      ]),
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
      case "linked-worktrees":
        return `Git worktrees inside the project folder can't go into a VM. Add them to .gitignore, or start without the folder's changes: ${files}`;
      case "unreadable":
        return `These can't be read or aren't ordinary files, so they can't go into a VM. Fix, move or ignore them (a folder by its own name), or start without the folder's changes: ${files}`;
      case "lfs":
        return `Changed Git LFS files can't go into a VM. Commit and push them first, or start without the folder's changes: ${files}`;
      case "lfs-unpushed":
        return `The unpushed commits have Git LFS files, whose content can't go into a VM. Push the commits first, or start without the folder's changes: ${files}`;
      case "too-big":
        return `The project folder's uncommitted files are over ${MAX_LOCAL_CHANGES_BYTES / 1024 / 1024} MiB, too much for a VM thread to bring. Commit and push, ignore or move the biggest: ${files}`;
      case "moved":
        return "The project folder has other commits or another branch checked out than when you chose to include its changes, so no thread was started. Check what it has now, then start again.";
      case "files-changed":
        return `The project folder's uncommitted files aren't the ones you were shown any more, so no thread was started. Check them, then start again.${files === "" ? "" : ` Changed since: ${files}`}`;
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

const filesChanged = (files: ReadonlyArray<string>) =>
  new VmLocalChangesError({
    reason: "files-changed",
    files: files.slice(0, MAX_LISTED_FILES),
    fileCount: files.length,
  });

export const problemOf = (
  reason: VmLocalChangesProblem["reason"],
  files: ReadonlyArray<string> = [],
) => ({
  reason,
  files: files.slice(0, MAX_LISTED_FILES),
  fileCount: files.length,
});

interface Change {
  readonly path: string;
  /** Against the commit, staged or not. */
  readonly kind: "added" | "modified" | "deleted";
}

const entryOf = ({ path, kind }: Change) => `${kind} ${path}`;

/** `git status --porcelain=v2 -z --no-renames`, as the paths of each kind. */
const parseStatus = (stdout: string) => {
  const changes: Array<Change> = [];
  const conflicts: Array<string> = [];
  const repositories: Array<string> = [];
  for (const entry of stdout.split("\0")) {
    const kind = entry[0];
    if (kind === "?") {
      const path = entry.slice(2);
      // Untracked files are listed one by one, so a folder here is a repository of its own.
      if (path.endsWith("/")) repositories.push(path.slice(0, -1));
      else changes.push({ path, kind: "added" });
    } else if (kind === "u") {
      conflicts.push(entry.split(" ").slice(10).join(" "));
    } else if (kind === "1") {
      const fields = entry.split(" ");
      const path = fields.slice(8).join(" ");
      const isRepository =
        fields[2]?.startsWith("S") === true || fields.slice(3, 6).includes(GITLINK);
      if (isRepository) repositories.push(path);
      else {
        changes.push({
          path,
          kind: fields[5] === "000000" ? "deleted" : fields[3] === "000000" ? "added" : "modified",
        });
      }
    }
  }
  return { changes, conflicts, repositories };
};

/** The folders Git left out because it couldn't look into them. */
const parseUnreadableFolders = (stderr: string) =>
  Array.from(
    stderr.matchAll(/^warning: could not open directory '(.+)\/': /gmu),
    ([, folder]) => `${folder}/`,
  );

export interface FolderState {
  readonly topLevel: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly uncommittedFiles: number;
  readonly fingerprint: string;
  /** The changed files with their kind of change, as the fingerprint has them. */
  readonly entries: ReadonlySet<string>;
  readonly newFiles: VcsVmLocalChangesResult["newFiles"];
  readonly problem?: VmLocalChangesProblem;
}

export const makeLocalChanges = Effect.fn("VmLocalChanges.make")(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  // What was shown last, by fingerprint, only so that a refusal can name what changed since.
  const shownEntries = new Map<string, ReadonlySet<string>>();
  const remember = ({ fingerprint, entries }: FolderState) => {
    shownEntries.delete(fingerprint);
    if (entries.size > MAX_REMEMBERED_FILES) return;
    shownEntries.set(fingerprint, entries);
    for (const oldest of shownEntries.keys()) {
      if (shownEntries.size <= MAX_REMEMBERED_FOLDERS) break;
      shownEntries.delete(oldest);
    }
  };
  const changedSince = (shown: string, { entries }: FolderState) => {
    const before = shownEntries.get(shown);
    if (before === undefined) return [];
    const paths = [...entries.difference(before), ...before.difference(entries)].map((entry) =>
      entry.slice(entry.indexOf(" ") + 1),
    );
    return Array.from(new Set(paths));
  };

  const execute = (
    cwd: string,
    args: ReadonlyArray<string>,
    {
      env,
      ...options
    }: Partial<Pick<GitVcsDriver.ExecuteGitInput, "env" | "stdin" | "allowNonZeroExit">> = {},
  ) =>
    git.execute({
      operation: "VmLocalChanges",
      cwd,
      args: ["--no-optional-locks", ...PLAIN_CONFIG, ...args],
      // The VM and the remote get the objects as they are, not what `git replace` shows for them.
      env: { ...env, GIT_NO_REPLACE_OBJECTS: "1", LC_ALL: "C" },
      timeoutMs: SNAPSHOT_TIMEOUT_MS,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      ...options,
    });
  const run = (...input: Parameters<typeof execute>) =>
    execute(...input).pipe(Effect.map(({ stdout }) => stdout));
  const line = (...input: Parameters<typeof run>) =>
    run(...input).pipe(Effect.map((stdout) => stdout.replace(/\r?\n$/u, "")));

  const checkedOut = Effect.fnUntraced(function* (cwd: string) {
    const quietly = { allowNonZeroExit: true };
    const [head, branch] = yield* Effect.all(
      [
        line(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], quietly),
        line(cwd, ["symbolic-ref", "--quiet", "HEAD"], quietly),
      ],
      { concurrency: "unbounded" },
    );
    return { head: head || null, branch: branchNameFromHeadRef(branch) };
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

  /** A file's size; undefined for what Git can't add, such as a pipe or a file of another user. */
  const sizeOf = (file: string) =>
    fileSystem.readLink(file).pipe(
      Effect.map((target): number | undefined => target.length),
      Effect.catch(() =>
        fileSystem
          .stat(file)
          .pipe(
            Effect.flatMap((info) =>
              info.type === "File"
                ? fileSystem.access(file, { readable: true }).pipe(Effect.as(Number(info.size)))
                : Effect.undefined,
            ),
          ),
      ),
      Effect.catch((error) =>
        // Gone meanwhile, which the snapshot sees.
        Effect.succeed(error.reason._tag === "NotFound" ? 0 : undefined),
      ),
    );

  /** Which of the repositories in the folder are checkouts of its own: `git worktree add` made them. */
  const linkedWorktrees = Effect.fnUntraced(function* (
    topLevel: string,
    repositories: ReadonlyArray<string>,
  ) {
    const listed = new Set(
      (yield* run(topLevel, ["worktree", "list", "--porcelain", "-z"]))
        .split("\0")
        .flatMap((entry) => (entry.startsWith("worktree ") ? [entry.slice(9)] : [])),
    );
    return repositories.filter((name) => listed.has(path.join(topLevel, name)));
  });

  /** What the folder has, and what stands in the way of bringing it into a VM. */
  const inspect = Effect.fn("VmLocalChanges.inspect")(function* (
    cwd: string,
  ): Effect.fn.Return<FolderState, GitCommandError> {
    const [topLevel, at, status] = yield* Effect.all(
      [
        line(cwd, ["rev-parse", "--show-toplevel"]),
        checkedOut(cwd),
        execute(cwd, [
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
    const { changes, conflicts, repositories } = parseStatus(status.stdout);
    const added = changes.filter(({ kind }) => kind === "added");
    // By name, not in Git's order: staging a file moves it there and changes nothing for a VM.
    const entries = [
      ...changes.map(entryOf),
      ...conflicts.map((file) => `conflict ${file}`),
      ...repositories.map((file) => `repository ${file}`),
    ].toSorted();
    const found = {
      topLevel,
      ...at,
      uncommittedFiles: changes.length + conflicts.length + repositories.length,
      fingerprint: Hex.encode(
        yield* digest
          .digest(Digest.sha256, new TextEncoder().encode([at.head ?? "", ...entries].join("\0")))
          .pipe(Effect.orDie),
      ),
      entries: new Set(entries),
      newFiles: {
        count: added.length,
        names: added.slice(0, MAX_NEW_FILE_NAMES).map((change) => change.path),
      },
    };
    if (at.head === null) return { ...found, problem: problemOf("no-commit") };
    if (at.branch === null) return { ...found, problem: problemOf("detached") };
    if (conflicts.length > 0) return { ...found, problem: problemOf("conflicts", conflicts) };
    if (repositories.length > 0) {
      const linked = yield* linkedWorktrees(topLevel, repositories);
      return {
        ...found,
        problem:
          linked.length > 0
            ? problemOf("linked-worktrees", linked)
            : problemOf("submodules", repositories),
      };
    }
    const files = yield* Effect.forEach(
      changes.filter(({ kind }) => kind !== "deleted"),
      ({ path: file }) =>
        sizeOf(path.join(topLevel, file)).pipe(Effect.map((size) => ({ path: file, size }))),
      { concurrency: 16 },
    );
    const unreadable = [
      ...parseUnreadableFolders(status.stderr),
      ...files.flatMap((file) => (file.size === undefined ? [file.path] : [])),
    ];
    if (unreadable.length > 0) return { ...found, problem: problemOf("unreadable", unreadable) };
    const problem = yield* checkFiles(
      topLevel,
      files.map((file) => ({ path: file.path, size: file.size ?? 0 })),
    );
    return problem === undefined ? found : { ...found, problem };
  });

  /** The folder's files as a commit on `head`; undefined when they are the commit's. */
  const snapshot = Effect.fn("VmLocalChanges.snapshot")(function* (
    { topLevel, entries: shown }: FolderState,
    head: string,
  ) {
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
    // `--sparse` for the files outside a sparse checkout, which Git refuses otherwise.
    yield* run(topLevel, ["add", "--all", "--sparse", "--", ":/"], { env });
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
    const unseen: Array<string> = [];
    for (let at = 0; at + 1 < entries.length; at += 2) {
      const [from = "", to = "", , blob = ""] = entries[at]!.slice(1).split(" ");
      const file = entries[at + 1]!;
      const kind = to === "000000" ? "deleted" : from === "000000" ? "added" : "modified";
      if (
        !shown.has(entryOf({ path: file, kind })) &&
        !shown.has(entryOf({ path: file, kind: "added" }))
      )
        unseen.push(file);
      if (from === GITLINK || to === GITLINK) repositories.push(file);
      else if (to !== "000000") files.push({ path: file, blob });
    }
    if (repositories.length > 0) {
      return yield* new VmLocalChangesError(problemOf("submodules", repositories));
    }
    // Written since `inspect` looked.
    if (unseen.length > 0) return yield* filesChanged(unseen);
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
    shown: OrchestrationV2LaunchLocalChanges,
  ) {
    const folder = yield* inspect(cwd);
    const moved = (at: { readonly head: string | null; readonly branch: string | null }) =>
      at.head !== shown.head || at.branch !== shown.branch;
    if (moved(folder)) return yield* new VmLocalChangesError({ reason: "moved" });
    if (folder.problem !== undefined) return yield* new VmLocalChangesError(folder.problem);
    if (folder.fingerprint !== shown.fingerprint) {
      return yield* filesChanged(changedSince(shown.fingerprint, folder));
    }
    const changes = yield* snapshot(folder, shown.head);
    // A commit or checkout meanwhile would mix two commits' files.
    if (moved(yield* checkedOut(cwd))) return yield* new VmLocalChangesError({ reason: "moved" });
    return { commit: shown.head, changes };
  });

  return {
    /** What to show the user, which a launch then has to find unchanged. */
    show: (cwd: string) =>
      inspect(cwd).pipe(Effect.tap((state) => Effect.sync(() => remember(state)))),
    capture,
  };
});
