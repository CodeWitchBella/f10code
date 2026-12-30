/**
 * The Files panel and file search for a VM thread: its folder in the guest, read by commands run
 * in the guest. The host checkout is never read for it. Client paths are checked here before they
 * reach the guest, and the guest's answers are bounded and parsed as untrusted.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProjectEntriesFailure,
  type ProjectEntry,
  ProjectFileFailure,
  type ProjectListEntriesInput,
  type ProjectListEntriesResult,
  type ProjectReadFileInput,
  type ProjectReadFileResult,
  type ProjectSearchContentsInput,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesInput,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts/project";
import {
  isVmThreadFolderFile,
  threadVmId,
  type VmState,
  vmThreadFolder,
  VM_WORKSPACE_PATH,
} from "@t3tools/contracts/vm";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import {
  insertRankedSearchResult,
  normalizeSearchQuery,
  PATH_QUERY_PREFIX_PATTERN,
  type RankedSearchResult,
  scoreQueryMatch,
} from "@t3tools/shared/searchRanking";
import { type VmHandle, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  GIT_GREP_MAX_OUTPUT_BYTES,
  gitGrepArgs,
  searchContentsWithGitGrep,
} from "../workspace/WorkspaceSearchIndex.ts";
import { decodeGuestText, runGuestCommand } from "./guestCommand.ts";
import { vmIdOf, vmMembers } from "./VmMembers.ts";

export class VmWorkspaceEntriesError extends Schema.TaggedError<VmWorkspaceEntriesError>()(
  "VmWorkspaceEntriesError",
  {
    failure: ProjectEntriesFailure,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class VmWorkspaceFileError extends Schema.TaggedError<VmWorkspaceFileError>()(
  "VmWorkspaceFileError",
  {
    failure: ProjectFileFailure,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export class VmAgentFileError extends Schema.TaggedError<VmAgentFileError>()("VmAgentFileError", {
  path: Schema.String,
  reason: Schema.Literals(["not-found", "refused", "unavailable"]),
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `${this.path} can't be read from this thread's VM: ${this.detail}`;
  }
}

const entriesError = (failure: ProjectEntriesFailure, message: string, cause?: unknown) =>
  new VmWorkspaceEntriesError({ failure, message, ...(cause === undefined ? {} : { cause }) });
const fileError = (failure: ProjectFileFailure, message: string, cause?: unknown) =>
  new VmWorkspaceFileError({ failure, message, ...(cause === undefined ? {} : { cause }) });

const notProvided = "VM threads aren't available on this server.";

interface ThreadGuest {
  readonly handle: VmHandle;
  readonly folder: string;
}

export interface VmWorkspaceFilesShape {
  readonly list: (
    threadId: ThreadId,
    input: ProjectListEntriesInput,
  ) => Effect.Effect<ProjectListEntriesResult, VmWorkspaceEntriesError>;
  readonly search: (
    threadId: ThreadId,
    input: ProjectSearchEntriesInput,
  ) => Effect.Effect<ProjectSearchEntriesResult, VmWorkspaceEntriesError>;
  readonly searchContents: (
    threadId: ThreadId,
    input: ProjectSearchContentsInput,
  ) => Effect.Effect<ProjectSearchContentsResult, VmWorkspaceEntriesError>;
  /** Read only: the agent owns the guest's files. */
  readonly readFile: (
    threadId: ThreadId,
    input: ProjectReadFileInput,
  ) => Effect.Effect<ProjectReadFileResult, VmWorkspaceFileError>;
  /**
   * Bytes of a guest file named as for `readFile`, with the size and revision of the file they came
   * from. With `revision`, it fails once that is another file or has changed. The caller bounds
   * `length`, which is held in memory.
   */
  readonly readFileRange: (
    threadId: ThreadId,
    input: {
      readonly path: string;
      readonly offset: number;
      readonly length: number;
      readonly revision?: string;
    },
  ) => Effect.Effect<
    { readonly bytes: Uint8Array; readonly size: number; readonly revision: string },
    VmWorkspaceFileError
  >;
  /** Counts a file being served from a thread's guest for as long as the scope; fails past the limit. */
  readonly holdOpenFile: (
    threadId: ThreadId,
  ) => Effect.Effect<void, VmWorkspaceFileError, Scope.Scope>;
  /**
   * The first `maxBytes` of a regular guest file the thread's own agent names by absolute path,
   * and the size the guest gave. Its real path must be in `/workspace`, the thread's own worktree
   * or `/tmp`.
   */
  readonly readAgentFile: (
    threadId: ThreadId,
    input: { readonly path: string; readonly maxBytes: number },
  ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly size: number }, VmAgentFileError>;
}

export class VmWorkspaceFiles extends Context.Reference<VmWorkspaceFilesShape>(
  "t3/vm/VmWorkspaceFiles",
  {
    // Fails closed, like the runtime: a server or harness without it reads no guest.
    defaultValue: () => ({
      list: () => Effect.fail(entriesError("directory_list_failed", notProvided)),
      search: () => Effect.fail(entriesError("search_index_search_failed", notProvided)),
      searchContents: () => Effect.fail(entriesError("search_index_search_failed", notProvided)),
      readFile: () => Effect.fail(fileError("operation_failed", notProvided)),
      readFileRange: () => Effect.fail(fileError("operation_failed", notProvided)),
      holdOpenFile: () => Effect.fail(fileError("operation_failed", notProvided)),
      readAgentFile: (_threadId, { path }) =>
        Effect.fail(new VmAgentFileError({ path, reason: "unavailable", detail: notProvided })),
    }),
  },
) {}

const COMMAND_TIMEOUT = Duration.seconds(30);
/** One folder's children; past this the listing says it was cut. */
const LIST_MAX_ENTRIES = 5_000;
/** Files considered by a name search, as the host's index caps its own. */
const SEARCH_MAX_FILES = 25_000;
/** What the host reads of a file for its preview. */
const READ_MAX_BYTES = 1024 * 1024;
/** Room for `splitSizedFile`'s first line. */
const SIZE_HEADER_BYTES = 32;
/** Room for the first line `READ_RANGE_SCRIPT` prints. */
const RANGE_HEADER_BYTES = 128;
/** Ranges read at once for one thread; a guest that never answers holds only its own thread's. */
const RANGE_READS_PER_THREAD = 4;
/** Files served at once from one thread. A paused video in an open tab counts as one. */
const OPEN_FILES_PER_THREAD = 16;
const OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
// No watcher sees into the guest, so a name search reuses its file list this long: typing a
// query asks the guest once, and a file the agent just made shows up a few seconds later.
const FILE_LIST_TTL = Duration.seconds(5);

// Client paths reach these scripts as arguments, never as script text. A path that resolves out of
// the thread's folder (through a link) is refused in the guest, and so is a folder that is its own ancestor.
const LIST_SCRIPT = `root=$(pwd -P) || exit 2
dir=$(realpath -e -- "./$1") || exit 3
case "$dir" in "$root" | "$root"/*) ;; *) exit 4 ;; esac
[ -d "$dir" ] || exit 5
rest=$1
cur=.
while [ -n "$rest" ]; do
  case $rest in
    */*) seg=\${rest%%/*}; rest=\${rest#*/} ;;
    *) seg=$rest; rest= ;;
  esac
  [ "$(realpath -e -- "$cur")" = "$dir" ] && exit 6
  cur=$cur/$seg
done
cd -- "$dir" || exit 3
list=$(mktemp) || exit 2
trap 'rm -f "$list"' EXIT
find . -mindepth 1 -maxdepth 1 ! -name .git -printf '%y%Y%P\\0' 2>/dev/null | head -z -n "$2" >"$list"
cat -- "$list"
printf '\\0'
cut -z -c3- -- "$list" | grep -zv '[][*?\\\\]' | sed -z 's|^|./|' |
  git -c core.fsmonitor=false check-ignore -z --stdin 2>/dev/null
exit 0
`;

const READ_SCRIPT = `root=$(pwd -P) || exit 2
file=$(realpath -e -- "./$1") || exit 3
case "$file" in "$root"/*) ;; *) exit 4 ;; esac
[ -f "$file" ] || exit 5
stat -L -c %s -- "$file" || exit 2
exec head -c "$2" -- "$file"
`;

// Judges the file it opened, not the path, as below. Prints its size and revision, then the range,
// and fails if the file changed under it.
const READ_RANGE_SCRIPT = `root=$(pwd -P) || exit 2
[ -e "./$1" ] || exit 3
[ -f "./$1" ] || exit 5
[ -r "./$1" ] || exit 3
exec 3<"./$1" || exit 3
file=$(readlink /proc/self/fd/3) || exit 2
case "$file" in "$root"/*) ;; *) exit 4 ;; esac
[ -f /proc/self/fd/3 ] || exit 5
version() { stat -L -c '%s %d:%i:%.9Y:%.9Z' /proc/self/fd/3; }
before=$(version) || exit 2
printf '%s\\n' "$before"
[ "$3" -gt 0 ] || exit 0
dd bs=65536 iflag=skip_bytes,count_bytes,fullblock skip="$2" count="$3" status=none <&3 || exit 2
[ "$(version)" = "$before" ] || exit 7
`;

// Judges the file it opened, not the path, so a link swapped in meanwhile changes nothing.
const READ_AGENT_FILE_SCRIPT = `[ -e "$1" ] || exit 3
[ -f "$1" ] || exit 5
[ -r "$1" ] || exit 3
exec 3<"$1" || exit 3
file=$(readlink /proc/self/fd/3) || exit 2
case "$file" in /workspace/*|"$3"/*|/tmp/*) ;; *) exit 4 ;; esac
[ -f /proc/self/fd/3 ] || exit 5
stat -L -c %s /proc/self/fd/3 || exit 2
exec head -c "$2" <&3
`;

const FILES_SCRIPT = `if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  git -c core.fsmonitor=false -c core.quotePath=false ls-files -z --cached --others --exclude-standard --deduplicate
else
  find . -path ./.git -prune -o -type f -printf '%P\\0'
fi 2>/dev/null | head -z -n "$1"
`;

const script = (body: string, ...args: ReadonlyArray<string>) => [
  "/bin/sh",
  "-c",
  body,
  "sh",
  ...args,
];

/**
 * A request path as a path below the guest's workspace: `""` for the workspace itself, undefined
 * when it leads out of it. Absolute paths count only under `folder`, where the thread works.
 */
const guestWorkspacePath = (requested: string, folder: string): string | undefined => {
  let relative = requested;
  if (relative.startsWith("/")) {
    if (relative !== folder && !relative.startsWith(`${folder}/`)) return undefined;
    relative = relative.slice(folder.length);
  } else if (relative.startsWith("~")) {
    return undefined;
  }
  // The guest's `$(realpath …)` drops trailing newlines, so such a name would read another file.
  if (/[\u0000-\u001f\u007f]/.test(relative)) return undefined;
  const segments: string[] = [];
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (segments.pop() === undefined) return undefined;
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
};

/** What the read scripts print: the file's size on a line, then its first bytes. */
const splitSizedFile = (stdout: Uint8Array) => {
  const header = stdout.subarray(0, SIZE_HEADER_BYTES).indexOf(0x0a);
  const size = header === -1 ? "" : decodeGuestText(stdout.subarray(0, header));
  return /^\d{1,15}$/.test(size)
    ? { size: Number(size), bytes: stdout.subarray(header + 1) }
    : undefined;
};

/** What `READ_RANGE_SCRIPT` prints. The guest makes it up, so the revision is only ever compared. */
const splitRange = (stdout: Uint8Array) => {
  const header = stdout.subarray(0, RANGE_HEADER_BYTES).indexOf(0x0a);
  const line = header === -1 ? "" : decodeGuestText(stdout.subarray(0, header));
  const [, size, revision] = /^(\d{1,15}) ([\d:.-]+)$/.exec(line) ?? [];
  return size === undefined || revision === undefined
    ? undefined
    : { size: Number(size), revision, bytes: stdout.subarray(header + 1) };
};

const fatalDecoder = new TextDecoder("utf-8", { fatal: true });
const decodeName = (bytes: Uint8Array): string | undefined => {
  try {
    return fatalDecoder.decode(bytes);
  } catch {
    return undefined;
  }
};

/** NUL-separated records; a cut-off last record is dropped. */
const splitRecords = (bytes: Uint8Array, truncated: boolean): Uint8Array[] => {
  const records: Uint8Array[] = [];
  let start = 0;
  for (let index = bytes.indexOf(0); index !== -1; index = bytes.indexOf(0, start)) {
    records.push(bytes.subarray(start, index));
    start = index + 1;
  }
  if (!truncated && start < bytes.length) records.push(bytes.subarray(start));
  return records;
};

const isPlainName = (name: string) =>
  name !== "" && name !== "." && name !== ".." && name !== ".git" && !name.includes("/");

export const isWorkspaceEntryPath = (path: string) => path.split("/").every(isPlainName);

/** A relative path the guest printed, if it is one the host can hand back as an entry. */
const workspaceEntryPath = (bytes: Uint8Array): string | undefined => {
  const path = decodeName(bytes);
  return path !== undefined && isWorkspaceEntryPath(path) ? path : undefined;
};

/** @internal Exported for tests. */
export const parseListing = (
  directory: string,
  bytes: Uint8Array,
  truncatedOutput: boolean,
): ProjectListEntriesResult => {
  const records = splitRecords(bytes, truncatedOutput);
  const separator = records.findIndex((record) => record.length === 0);
  const listed = separator === -1 ? records : records.slice(0, separator);
  const ignored = new Set<string>();
  if (separator !== -1) {
    for (const record of records.slice(separator + 1)) {
      const name = decodeName(record);
      if (name?.startsWith("./")) ignored.add(name.slice(2));
    }
  }
  const prefix = directory === "" ? "" : `${directory}/`;
  const entries: ProjectEntry[] = [];
  for (const record of listed.slice(0, LIST_MAX_ENTRIES)) {
    if (record.length < 3) continue;
    const kind =
      record[1] === 0x64 /* d */ ? "directory" : record[1] === 0x66 /* f */ ? "file" : undefined;
    const name = decodeName(record.subarray(2));
    if (kind === undefined || name === undefined || !isPlainName(name)) continue;
    entries.push({
      path: `${prefix}${name}`,
      kind,
      ...(ignored.has(name) ? { ignored: true } : {}),
    });
  }
  return {
    entries,
    truncated: truncatedOutput || separator === -1 || listed.length > LIST_MAX_ENTRIES,
  };
};

/** The files a name search ranks, and their folders. */
const workspaceEntries = (paths: ReadonlyArray<string>): ProjectEntry[] => {
  const directories = new Set<string>();
  for (const path of paths) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) {
      directories.add(path.slice(0, slash));
    }
  }
  return [
    ...[...directories].map((path): ProjectEntry => ({ path, kind: "directory" })),
    ...paths.map((path): ProjectEntry => ({ path, kind: "file" })),
  ];
};

const scoreEntry = (entry: ProjectEntry, query: string): number | null => {
  const path = entry.path.toLowerCase();
  const name = path.slice(path.lastIndexOf("/") + 1);
  const byName = scoreQueryMatch({
    value: name,
    query,
    exactBase: 0,
    prefixBase: 10,
    boundaryBase: 20,
    includesBase: 30,
    fuzzyBase: 100,
  });
  if (byName !== null) return byName;
  return scoreQueryMatch({
    value: path,
    query,
    exactBase: 0,
    prefixBase: 200,
    boundaryBase: 210,
    includesBase: 220,
    fuzzyBase: 300,
  });
};

const rankEntries = (
  paths: ReadonlyArray<string>,
  input: Pick<ProjectSearchEntriesInput, "query" | "limit" | "kind" | "imageOnly">,
  truncatedFiles: boolean,
): ProjectSearchEntriesResult => {
  const query = normalizeSearchQuery(input.query, {
    trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
  });
  const candidates = workspaceEntries(paths).filter(
    (entry) =>
      (input.kind === undefined || entry.kind === input.kind) &&
      (!input.imageOnly || (entry.kind === "file" && isProjectFaviconPath(entry.path))),
  );
  const ranked: RankedSearchResult<ProjectEntry>[] = [];
  let matched = 0;
  for (const entry of candidates) {
    const score =
      query === ""
        ? entry.path.split("/").length * 1000 + entry.path.length
        : scoreEntry(entry, query);
    if (score === null) continue;
    matched += 1;
    insertRankedSearchResult(ranked, { item: entry, score, tieBreaker: entry.path }, input.limit);
  }
  return {
    entries: ranked.map((result) => result.item),
    truncated: truncatedFiles || matched > input.limit,
  };
};

/** Why a VM that neither runs nor hibernates has no files to show. */
const noGuest = (state: VmState | undefined) => {
  if (state?.deleted) return "This thread's VM was deleted. Its next turn starts a new one.";
  if (state === undefined || state.status === "absent") {
    return "This thread has no VM yet. It starts with the thread's first turn.";
  }
  return state.hibernated
    ? "This thread's VM can't go on from where it was saved. Its next turn or terminal starts it."
    : "This thread's VM is stopped. Its next turn or terminal starts it.";
};

/** @internal */
export const make = Effect.gen(function* () {
  const runtime = yield* VmRuntime;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  // Browsing wakes a hibernated VM, as a checkpoint diff does, but never boots a stopped one or
  // makes a disk. A thread that can't be read, or isn't a VM thread, has no guest to read.
  const guest = Effect.fn("VmWorkspaceFiles.guest")(function* <E>(
    threadId: ThreadId,
    onError: (message: string, cause?: unknown) => E,
  ) {
    const thread = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread?.isolation !== "vm") {
      return yield* Effect.fail(onError("This thread has no VM to read files from."));
    }
    // Hibernated, it resumes in well under a second. Stopped, it would boot from scratch, which
    // opening a restored Files tab shouldn't do.
    const handle = yield* runtime
      .ensure(threadVmId(thread), { needs: "memory" })
      .pipe(
        Effect.catch((cause) =>
          cause._tag === "VmNotRunningError"
            ? Stream.runHead(runtime.state(threadVmId(thread))).pipe(
                Effect.flatMap((state) =>
                  Effect.fail(onError(noGuest(Option.getOrUndefined(state)), cause)),
                ),
              )
            : Effect.fail(onError(cause.message, cause)),
        ),
      );
    return { handle, folder: vmThreadFolder(thread) } satisfies ThreadGuest;
  });

  const run = <E>(
    { handle, folder }: ThreadGuest,
    command: ReadonlyArray<string>,
    maxOutputBytes: number,
    onError: (message: string, cause?: unknown) => E,
  ) =>
    runGuestCommand(handle, {
      command,
      cwd: folder,
      maxOutputBytes,
      timeout: COMMAND_TIMEOUT,
    }).pipe(
      Effect.mapError((cause) => onError(cause.message, cause)),
      Effect.flatMap((result) =>
        Effect.fromOption(result).pipe(
          Effect.mapError(() => onError("The VM took too long to answer.")),
        ),
      ),
    );

  const listFailure = (message: string, cause?: unknown) =>
    entriesError("directory_list_failed", message, cause);
  const searchFailure = (message: string, cause?: unknown) =>
    entriesError("search_index_search_failed", message, cause);

  const listFiles = Effect.fn("VmWorkspaceFiles.listFiles")(function* (handle: ThreadGuest) {
    const result = yield* run(
      handle,
      script(FILES_SCRIPT, String(SEARCH_MAX_FILES + 1)),
      OUTPUT_MAX_BYTES,
      searchFailure,
    );
    const paths = splitRecords(result.stdout, result.truncated).flatMap((record) => {
      const path = workspaceEntryPath(record);
      return path === undefined ? [] : [path];
    });
    return {
      paths: paths.slice(0, SEARCH_MAX_FILES),
      truncated: result.truncated || paths.length > SEARCH_MAX_FILES,
    };
  });

  // Single-flight per thread: a burst of keystrokes shares one guest listing.
  const fileLists = yield* Cache.makeWith(
    (threadId: ThreadId) =>
      guest(threadId, searchFailure).pipe(Effect.flatMap((handle) => listFiles(handle))),
    {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? FILE_LIST_TTL : Duration.zero),
    },
  );
  // The thread is checked on every call; only the listing is reused.
  const cachedFiles = Effect.fn("VmWorkspaceFiles.cachedFiles")(function* (threadId: ThreadId) {
    yield* guest(threadId, searchFailure);
    return yield* Cache.get(fileLists, threadId);
  });

  const list: VmWorkspaceFilesShape["list"] = Effect.fn("VmWorkspaceFiles.list")(
    function* (threadId, input) {
      if (input.directoryPath === undefined) {
        const files = yield* cachedFiles(threadId).pipe(
          Effect.mapError((error) => listFailure(error.message, error.cause)),
        );
        return { entries: workspaceEntries(files.paths), truncated: files.truncated };
      }
      const handle = yield* guest(threadId, listFailure);
      const directory = guestWorkspacePath(input.directoryPath, handle.folder);
      if (directory === undefined || directory.split("/").includes(".git")) {
        return yield* listFailure("That folder is outside the VM's workspace.");
      }
      const result = yield* run(
        handle,
        script(LIST_SCRIPT, directory, String(LIST_MAX_ENTRIES + 1)),
        OUTPUT_MAX_BYTES,
        listFailure,
      );
      switch (result.exitCode) {
        case 3:
          return yield* listFailure("That folder doesn't exist in the VM.");
        case 4:
          return yield* listFailure("That folder leads outside the VM's workspace.");
        case 5:
          return yield* listFailure("That path isn't a folder.");
        case 6:
          return yield* listFailure("That folder links back to one of its parents.");
      }
      if (result.exitCode !== 0 && !result.truncated) {
        return yield* listFailure("The VM couldn't list that folder.");
      }
      return parseListing(directory, result.stdout, result.truncated);
    },
  );

  const search: VmWorkspaceFilesShape["search"] = Effect.fn("VmWorkspaceFiles.search")(
    function* (threadId, input) {
      const files = yield* cachedFiles(threadId);
      return rankEntries(files.paths, input, files.truncated);
    },
  );

  const searchContents: VmWorkspaceFilesShape["searchContents"] = Effect.fn(
    "VmWorkspaceFiles.searchContents",
  )(function* (threadId, input) {
    const handle = yield* guest(threadId, searchFailure);
    const result = yield* searchContentsWithGitGrep(
      input,
      (pattern, options) =>
        run(
          handle,
          ["git", ...gitGrepArgs(pattern, options)],
          GIT_GREP_MAX_OUTPUT_BYTES,
          searchFailure,
        ).pipe(
          Effect.map((grep) =>
            Option.some({
              // A cut-off run was stopped, not failed: what it printed still counts.
              exitCode: grep.truncated ? 0 : grep.exitCode,
              stdout: decodeGuestText(grep.stdout),
              stderr: grep.stderr,
              stdoutTruncated: grep.truncated,
            }),
          ),
        ),
      // Paths come from the guest: one that isn't a plain path below the workspace is dropped.
      (path) => Effect.succeed(!isWorkspaceEntryPath(path)),
    );
    if (Option.isNone(result)) {
      return yield* searchFailure("The VM's workspace couldn't be searched.");
    }
    return result.value;
  });

  /** The folder of another thread of the VM that has the file: all of a VM's threads share it. */
  const otherMemberFolder = Effect.fnUntraced(function* (
    threadId: ThreadId,
    path: string,
    own: string,
  ) {
    if (!isVmThreadFolderFile(path) || path.startsWith(`${own}/`)) return undefined;
    const members = yield* vmIdOf(threadId).pipe(
      Effect.flatMap(vmMembers),
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      Effect.orElseSucceed(() => []),
    );
    return members.map(vmThreadFolder).find((folder) => path.startsWith(`${folder}/`));
  });

  const readFailure = (message: string, cause?: unknown) =>
    fileError("operation_failed", message, cause);

  /** The guest, and the path in it below `handle.folder`, that a client's file path names. */
  const guestFile = Effect.fnUntraced(function* (threadId: ThreadId, requested: string) {
    const own = yield* guest(threadId, readFailure);
    const other = yield* otherMemberFolder(threadId, requested, own.folder);
    const handle = other === undefined ? own : { ...own, folder: other };
    const path = guestWorkspacePath(requested, handle.folder);
    if (path === undefined) {
      return yield* fileError(
        "workspace_path_outside_root",
        "That file is outside the VM's workspace.",
      );
    }
    if (path === "") {
      return yield* fileError("path_not_file", "That path is the VM's workspace folder.");
    }
    return { handle, path, shared: other !== undefined };
  });

  /** The exit codes of `READ_SCRIPT` and `READ_RANGE_SCRIPT`. */
  const checkReadExit = (exitCode: number) => {
    switch (exitCode) {
      case 0:
        return Effect.void;
      case 3:
        return Effect.fail(readFailure("That file doesn't exist in the VM."));
      case 4:
        return Effect.fail(
          fileError("resolved_path_outside_root", "That file leads outside the VM's workspace."),
        );
      case 5:
        return Effect.fail(fileError("path_not_file", "That path isn't a regular file."));
      case 7:
        return Effect.fail(readFailure("That file changed."));
      default:
        return Effect.fail(readFailure("The VM couldn't read that file."));
    }
  };

  const readFile: VmWorkspaceFilesShape["readFile"] = Effect.fn("VmWorkspaceFiles.readFile")(
    function* (threadId, input) {
      const { handle, path, shared } = yield* guestFile(threadId, input.relativePath);
      const result = yield* run(
        handle,
        script(READ_SCRIPT, path, String(READ_MAX_BYTES)),
        READ_MAX_BYTES + SIZE_HEADER_BYTES,
        readFailure,
      );
      const absent = {
        relativePath: path,
        contents: "",
        byteLength: 0,
        truncated: false,
        exists: false,
      };
      if (result.exitCode === 3 && input.allowMissing === true) return absent;
      yield* checkReadExit(result.exitCode);
      const read = splitSizedFile(result.stdout);
      if (read === undefined) return yield* readFailure("The VM's answer couldn't be read.");
      const byteLength = read.size;
      const bytes = read.bytes.subarray(0, READ_MAX_BYTES);
      const truncated = byteLength > bytes.length;
      const binary = () =>
        fileError("binary_file", "That file is binary and can't be shown as text.");
      if (bytes.includes(0)) return yield* binary();
      const contents = yield* Effect.try({
        // As on the host: invalid UTF-8 is binary, and a character the limit split is dropped.
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: truncated }),
        catch: binary,
      });
      return {
        relativePath: shared ? input.relativePath : path,
        contents,
        byteLength: Math.max(byteLength, bytes.length),
        truncated,
        readOnly: true,
      };
    },
  );

  const rangeReads = yield* RcMap.make({
    lookup: (_threadId: ThreadId) => Semaphore.make(RANGE_READS_PER_THREAD),
  });
  const readFileRange: VmWorkspaceFilesShape["readFileRange"] = Effect.fn(
    "VmWorkspaceFiles.readFileRange",
  )(function* (threadId, input) {
    const permits = yield* RcMap.get(rangeReads, threadId);
    // The thread and its VM are checked inside, so after any wait for a turn.
    return yield* Effect.gen(function* () {
      const { handle, path } = yield* guestFile(threadId, input.path);
      const result = yield* run(
        handle,
        script(READ_RANGE_SCRIPT, path, String(input.offset), String(input.length)),
        input.length + RANGE_HEADER_BYTES,
        readFailure,
      );
      yield* checkReadExit(result.exitCode);
      const read = splitRange(result.stdout);
      if (read === undefined) return yield* readFailure("The VM's answer couldn't be read.");
      if (input.revision !== undefined && read.revision !== input.revision) {
        return yield* readFailure("That file changed.");
      }
      const expected = Math.max(0, Math.min(input.length, read.size - input.offset));
      if (read.bytes.length !== expected) {
        return yield* readFailure("The VM's answer couldn't be read.");
      }
      return read;
    }).pipe(permits.withPermit);
  }, Effect.scoped);

  const openFiles = new Map<ThreadId, number>();
  const holdOpenFile: VmWorkspaceFilesShape["holdOpenFile"] = (threadId) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const open = openFiles.get(threadId) ?? 0;
        if (open >= OPEN_FILES_PER_THREAD) {
          return Effect.fail(readFailure("Too many of this VM's files are open."));
        }
        openFiles.set(threadId, open + 1);
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          const open = (openFiles.get(threadId) ?? 0) - 1;
          if (open > 0) openFiles.set(threadId, open);
          else openFiles.delete(threadId);
        }),
    );

  const readAgentFile: VmWorkspaceFilesShape["readAgentFile"] = Effect.fn(
    "VmWorkspaceFiles.readAgentFile",
  )(function* (threadId, { path, maxBytes }) {
    const failure = (reason: VmAgentFileError["reason"]) => (detail: string, cause?: unknown) =>
      new VmAgentFileError({
        path,
        reason,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const refused = failure("refused");
    const unavailable = failure("unavailable");
    if (!path.startsWith("/") || /[\u0000-\u001f\u007f]/.test(path)) {
      return yield* refused("Pass an absolute path.");
    }
    const handle = yield* guest(threadId, unavailable);
    const result = yield* run(
      handle,
      script(READ_AGENT_FILE_SCRIPT, path, String(maxBytes), handle.folder),
      maxBytes + SIZE_HEADER_BYTES,
      unavailable,
    );
    switch (result.exitCode) {
      case 0:
        break;
      case 3:
        return yield* failure("not-found")("It doesn't exist or can't be opened.");
      case 4:
        return yield* refused(
          `Only files in ${[...new Set([VM_WORKSPACE_PATH, handle.folder])].join(", ")} and /tmp can be used.`,
        );
      case 5:
        return yield* refused("It isn't a regular file.");
      default:
        return yield* unavailable("The VM couldn't read it.");
    }
    const read = splitSizedFile(result.stdout);
    if (read === undefined) return yield* unavailable("The VM's answer couldn't be read.");
    return { size: read.size, bytes: read.bytes.subarray(0, maxBytes) };
  });

  return {
    list,
    search,
    searchContents,
    readFile,
    readFileRange,
    holdOpenFile,
    readAgentFile,
  } satisfies VmWorkspaceFilesShape;
});

export const layer = Layer.effect(VmWorkspaceFiles, make);
