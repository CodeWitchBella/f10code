// oxlint-disable effecttsgo/node-builtin-import -- a synchronous SHA-256 for setup image names.
/**
 * Project layers: read-only squashfs images of a project's repository and checkout, the shared
 * lower layer of `/workspace` in its VM threads, and setup images of what the project's setup
 * changed in the guest's root. Each thread directory hard-links its layer (and setup image) while
 * it needs it, so the link count is the file's reference count.
 */
import * as NodeCrypto from "node:crypto";

import {
  F10_PROJECT_FILE_MAX_SIZE,
  F10_PROJECT_FILE_NAME,
} from "@t3tools/contracts/f10ProjectFile";
import { parseF10ProjectFile } from "@t3tools/shared/f10ProjectFile";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { configEnv, VM_GIT_REMOTE_URL } from "./gitRoute.ts";
import { shortHash, type VmThreadRepository } from "./VmRuntime.ts";

/** In a thread's directory: the hard link to the layer its data disk was made over. */
export const THREAD_LAYER_FILE = "layer.sqfs";
/** In a thread's directory: the hard link to its project's setup image, when it has one. */
export const THREAD_SETUP_FILE = "setup.img";
/** A new disk gets its project's newest layer while it is younger than this, or a new one. */
export const LAYER_REUSE_TIME = Duration.days(7);
// A build directory this old was left by a server that stopped mid-build: longer than a setup
// build's boot, run and capture timeouts together.
const ABANDONED_BUILD_AGE = Duration.hours(2);
const BUILD_PREFIX = ".build-";
const LAYER_NAME = /^(\d{13})-[0-9a-f]{6}\.sqfs$/u;
// Built at, a random suffix, the image it was made over, its key, and whether only the threads it
// was made for get it (`branch-` before keys said what is copied).
const SETUP_NAME = /^(\d{13})-[0-9a-f]{6}-([0-9a-f]{64})-([0-9a-f]{64})\.((?:own|branch)-)?setup$/u;
/** Images of setups no thread links that a sweep leaves for new disks, for each VM image. */
const MAX_UNLINKED_SETUPS = 3;
/** Bump when the host stages files for a setup, or runs it, another way than its key says. */
const SETUP_KEY_VERSION = 1;
const MAX_COPIED_FILES = 5_000;
const MAX_COPIED_MIB = 100;
// A branch chooses the patterns, and Git's matcher backtracks.
const READ_TIMEOUT = Duration.seconds(30);
const MAX_READ_OUTPUT = 32 * 1024 * 1024;
// Of all the patterns together: it only adds a hint to a failed setup's output.
const UNMATCHED_TIMEOUT = Duration.seconds(10);
// The whole tree of a commit, over 400,000 files. `diff-tree` holds every match in memory before it
// prints one, and a few KiB of trees that repeat each other name more files than fit there.
const MAX_TREE_OUTPUT = 64 * 1024 * 1024;
// Git's exit code for an option it doesn't know.
const GIT_USAGE = 129;
const MAX_UNMATCHED_LENGTH = 1000;
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
// As JSON, since scripts and paths can hold any separator.
const setupKey = (parts: ReadonlyArray<unknown>) => sha256(JSON.stringify(parts));
// The guest image's `agent`, who owns the files of a clone it makes itself.
const GUEST_UID = "1000";
const GUEST_CONFIG = [
  ["core.checkStat", "minimal"],
  ["core.trustctime", "false"],
  ["core.preloadIndex", "false"],
] as const;
const OUTPUT_TAIL = 4096;
const PARTIAL_CLONE =
  "The project folder is a partial clone (git clone --filter), so it lacks files its VMs need. Clone the repository again without --filter, and use that folder for the project.";
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

// Read as a guest's clone would be: no host or user config
// (filters, hooks, templates), and nothing in the layer naming the host repository.
const BUILD_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.logAllRefUpdates", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

const ESCAPE_SEQUENCE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-_])/gu;

/** Guest output made safe to show: no escape sequences, control or format characters. */
export const sanitizeGuestOutput = (output: string) =>
  output
    .replace(ESCAPE_SEQUENCE, "")
    .replace(/[^\P{Cc}\n\t]|\p{Cf}/gu, "")
    .trim();

export class ProjectLayerError extends Schema.TaggedError<ProjectLayerError>()(
  "ProjectLayerError",
  {
    step: Schema.Literals(["init", "fetch", "checkout", "squash", "setup", "store", "link"]),
    exitCode: Schema.optional(Schema.Number),
    /** Set when a `setup` step failed for the project's own reasons, not the host's. */
    setupProblem: Schema.optional(
      Schema.Literals(["branch-missing", "file-invalid", "script-failed", "timed-out"]),
    ),
    /** The end of the failed command's output; for `setup`, the guest's. */
    output: Schema.optional(Schema.String),
    /** What went wrong, written by the host for the user. */
    reason: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const exit = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    // Only the setup's output is the project's own to read; the rest can name host paths.
    if (this.step === "setup") {
      const reason = this.reason === undefined ? "" : `: ${this.reason}`;
      const output = sanitizeGuestOutput(this.output ?? "");
      const tail = output === "" ? "" : ` The end of its output:\n${output}`;
      return `The project's VM setup failed${exit}${reason}.${tail}`;
    }
    return (
      this.reason ?? `Building the project layer for a VM thread failed at ${this.step}${exit}.`
    );
  }
}

/** One of a setup's scripts, under the name its output says it by. */
export interface ProjectSetupScript {
  readonly name: string;
  readonly script: string;
}

/** A file a setup gets a copy of. */
interface CopiedFile {
  readonly mode: string;
  readonly blob: string;
  /** Its bytes, a character each: Git's paths need not be text. */
  readonly path: string;
}

/** How a store gets a project's setup image: made in a VM over the image, never on the host. */
export interface ProjectLayerSetup {
  /** What the setup runs over, the VM image: a new one means a new setup image. */
  readonly image: string;
  /**
   * Runs `scripts` in turn in a VM over the image, in a copy of `workspace`, and leaves the image
   * of what they changed at `output`, which the host never reads.
   */
  readonly run: (input: {
    readonly workspace: string;
    readonly scripts: ReadonlyArray<ProjectSetupScript>;
    readonly output: string;
  }) => Effect.Effect<void, ProjectLayerError>;
}

export interface ProjectLayerTools {
  readonly git: string;
  readonly mksquashfs: string;
}

const COPIED_MODES: ReadonlySet<string> = new Set(["100644", "100755"]);
const tooManyFiles = new ProjectLayerError({
  step: "setup",
  reason: `The files it copies are more than ${MAX_COPIED_FILES} or larger than ${MAX_COPIED_MIB} MiB together. Name fewer of them`,
});

const pathspecOf = (pattern: string) => `:(top,glob)${pattern}`;

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

export const makeProjectLayers = Effect.fnUntraced(function* (options: {
  /** `<T3 home>/vm/layers`: one directory per repository, holding its layers and setup images. */
  readonly directory: string;
  readonly searchPath: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = {
    PATH: options.searchPath || DEFAULT_PATH,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...configEnv(BUILD_CONFIG),
  };
  // Per repository: concurrent new disks share one build, and a sweep never races a link here.
  const locks = new Map<string, Semaphore.Semaphore>();
  const lockOf = (repository: string) => {
    let lock = locks.get(repository);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(repository, lock);
    }
    return lock;
  };
  const withRepositoryLock = <A, E, R>(repository: string, effect: Effect.Effect<A, E, R>) =>
    Semaphore.withPermit(lockOf(repository), effect);
  const storeOf = (repository: VmThreadRepository) =>
    path.join(options.directory, shortHash(repository.gitDirectory));

  const builtAt = (name: string) => Number((LAYER_NAME.exec(name) ?? SETUP_NAME.exec(name))?.[1]);
  const isFresh = (name: string, now: number) =>
    now - builtAt(name) < Duration.toMillis(LAYER_REUSE_TIME);
  const newestFirst = (names: ReadonlyArray<string>, pattern: RegExp) =>
    names
      .filter((name) => pattern.test(name))
      .sort()
      .reverse();
  const parseSetupName = (name: string) => {
    const [, , image = "", key = "", own] = SETUP_NAME.exec(name) ?? [];
    return { image, key, own: own !== undefined };
  };

  const capture = Effect.fnUntraced(
    function* (
      step: ProjectLayerError["step"],
      command: string,
      args: ReadonlyArray<string>,
      cwd: string,
    ) {
      const child = yield* spawner.spawn(
        ChildProcess.make(command, args, { cwd, env, extendEnv: false, stdin: "ignore" }),
      );
      const [output, exitCode] = yield* Effect.all(
        [
          child.all.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (tail, chunk) => (tail + chunk).slice(-OUTPUT_TAIL),
            ),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode, output };
    },
    Effect.scoped,
    (effect, step) =>
      effect.pipe(
        Effect.catchTags({ PlatformError: (cause) => new ProjectLayerError({ step, cause }) }),
      ),
  );

  const run = (
    step: ProjectLayerError["step"],
    command: string,
    args: ReadonlyArray<string>,
    cwd: string,
  ) =>
    capture(step, command, args, cwd).pipe(
      Effect.flatMap(({ exitCode, output }) =>
        exitCode === 0
          ? Effect.void
          : Effect.fail(new ProjectLayerError({ step, exitCode, output })),
      ),
    );

  const storeError = (cause: PlatformError.PlatformError) =>
    new ProjectLayerError({ step: "store", cause });

  const servedBy = Effect.fnUntraced(function* (repository: VmThreadRepository) {
    const served = yield* repository.served.pipe(
      Effect.mapError((cause) => new ProjectLayerError({ step: "fetch", cause })),
    );
    return served ?? (yield* new ProjectLayerError({ step: "fetch" }));
  });

  /** A scoped build directory of `store`. */
  const makeStaging = (store: string) =>
    fs
      .makeDirectory(store, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(fs.makeTempDirectoryScoped({ directory: store, prefix: BUILD_PREFIX })),
        Effect.mapError(storeError),
      );

  /** A squashfs of `directory`, whose files are the guest's `agent`'s. */
  const squash = Effect.fnUntraced(function* (
    tools: ProjectLayerTools,
    directory: string,
    staging: string,
  ) {
    const image = path.join(staging, "layer.sqfs");
    yield* run(
      "squash",
      tools.mksquashfs,
      [
        directory,
        image,
        "-noappend",
        "-no-xattrs",
        "-no-progress",
        "-force-uid",
        GUEST_UID,
        "-force-gid",
        GUEST_UID,
      ],
      staging,
    );
    yield* fs.chmod(image, 0o444).pipe(Effect.mapError(storeError));
    return image;
  });

  /** A layer: what the git route serves, checked out at its default branch. */
  const stageLayer = Effect.fnUntraced(function* (
    repository: VmThreadRepository,
    staging: string,
    tools: ProjectLayerTools,
  ) {
    const checkout = path.join(staging, "workspace");
    yield* run("init", tools.git, ["init", "--quiet", "--template=", checkout], staging);
    yield* run("init", tools.git, ["remote", "add", "origin", VM_GIT_REMOTE_URL], checkout);
    const served = yield* servedBy(repository);
    yield* run(
      "fetch",
      tools.git,
      ["fetch", "--quiet", "--no-tags", served.directory, "+refs/heads/*:refs/remotes/origin/*"],
      checkout,
    ).pipe(
      Effect.mapError((error) =>
        served.partial === true
          ? new ProjectLayerError({ step: "fetch", reason: PARTIAL_CLONE, cause: error })
          : error,
      ),
    );
    // Detached, with no local branch: each thread checks out its own branch over it.
    yield* run("checkout", tools.git, ["checkout", "--quiet", "--detach", served.commit], checkout);
    // The guest sees other inodes, owners and ctimes, and whole-second mtimes: checked by size
    // and mtime, refreshed a second after the files, the index stays valid there. squashfs
    // caches few metadata blocks, which git's parallel index preload thrashes (10x slower).
    for (const [key, value] of GUEST_CONFIG) {
      yield* run("checkout", tools.git, ["config", key, value], checkout);
    }
    yield* Effect.sleep("1100 millis");
    yield* run("checkout", tools.git, ["update-index", "-q", "--refresh"], checkout);
    // It names the host repository.
    yield* fs
      .remove(path.join(checkout, ".git", "FETCH_HEAD"), { force: true })
      .pipe(Effect.mapError(storeError));
    return yield* squash(tools, checkout, staging);
  });

  // Built at, then a random suffix, so names sort by age.
  const newName = Effect.fnUntraced(function* (suffix: string) {
    const random = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
    const now = yield* Clock.currentTimeMillis;
    return `${String(now).padStart(13, "0")}-${random}${suffix}`;
  });

  const build = Effect.fn("ProjectLayers.build")(function* (
    repository: VmThreadRepository,
    store: string,
    tools: ProjectLayerTools,
  ) {
    const image = yield* stageLayer(repository, yield* makeStaging(store), tools);
    const layer = path.join(store, yield* newName(".sqfs"));
    yield* fs.rename(image, layer).pipe(Effect.mapError(storeError));
    return layer;
  }, Effect.scoped);

  /**
   * All a Git command in `served` prints, a character for each byte. That is a repository of only
   * the project's objects: no config, hooks or attributes of the project folder or the user.
   */
  const readGit = Effect.fnUntraced(
    function* (
      tools: ProjectLayerTools,
      served: { readonly directory: string; readonly partial?: boolean },
      args: ReadonlyArray<string>,
      input: {
        readonly stdin?: string;
        readonly cwd?: string;
        readonly env?: typeof env;
        /** Fails with `error` past `bytes` of output, and returns none of it. */
        readonly within?: { readonly bytes: number; readonly error: ProjectLayerError };
      } = {},
    ) {
      const { bytes, error } = input.within ?? { bytes: MAX_READ_OUTPUT, error: tooManyFiles };
      const child = yield* spawner.spawn(
        ChildProcess.make(tools.git, ["--git-dir", served.directory, ...args], {
          cwd: input.cwd ?? served.directory,
          env: { ...env, ...input.env },
          extendEnv: false,
          stdin: Stream.make(Buffer.from(input.stdin ?? "", "latin1")),
          stderr: "ignore",
        }),
      );
      const chunks: Array<Uint8Array> = [];
      let size = 0;
      yield* Stream.runForEach(child.stdout, (chunk) => {
        size += chunk.length;
        if (input.within === undefined) chunks.push(chunk);
        return size > bytes ? error : Effect.void;
      });
      const exitCode = yield* child.exitCode;
      if (exitCode !== 0) {
        return yield* new ProjectLayerError({
          step: "fetch",
          exitCode,
          ...(served.partial === true ? { reason: PARTIAL_CLONE } : {}),
        });
      }
      return Buffer.concat(chunks).toString("latin1");
    },
    Effect.scoped,
    Effect.catchTags({
      PlatformError: (cause) => new ProjectLayerError({ step: "setup", cause }),
    }),
    Effect.timeoutOrElse({
      duration: READ_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new ProjectLayerError({
            step: "setup",
            reason: "Finding the files it copies took too long. Use fewer or simpler patterns",
          }),
        ),
    }),
  );

  /** The `vmSetup` of the commit's `.f10code.yaml`, which anyone who can push a branch writes. */
  const committedSetup = Effect.fnUntraced(function* (
    tools: ProjectLayerTools,
    served: Effect.Success<ReturnType<typeof servedBy>>,
    commit: string,
    branch: "the thread's branch" | "the default branch",
  ) {
    const invalidFile = (problem: string) =>
      new ProjectLayerError({
        step: "setup",
        setupProblem: "file-invalid",
        reason: `${F10_PROJECT_FILE_NAME} on ${branch}: ${problem.replace(/\.$/u, "")}`,
      });
    const listed = yield* readGit(tools, served, [
      "ls-tree",
      "-z",
      "-l",
      "--full-tree",
      commit,
      "--",
      F10_PROJECT_FILE_NAME,
    ]);
    if (listed === "") return undefined;
    const [, mode = "", blob = "", size = ""] = /^(\d+) \w+ (\w+) +(\S+)\t/u.exec(listed) ?? [];
    if (!COPIED_MODES.has(mode)) return yield* invalidFile("It must be a regular file");
    if (Number(size) > F10_PROJECT_FILE_MAX_SIZE) {
      return yield* invalidFile("The file is too large");
    }
    const bytes = Buffer.from(yield* readGit(tools, served, ["cat-file", "blob", blob]), "latin1");
    const text = yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => invalidFile("It isn't UTF-8 text"),
    });
    const parsed = parseF10ProjectFile(text);
    if (Result.isFailure(parsed)) return yield* invalidFile(parsed.failure);
    return parsed.success.vmSetup;
  });

  /** Git's empty tree, which every repository has, of whichever hash it uses. */
  const emptyTreeOf = (
    tools: ProjectLayerTools,
    served: Effect.Success<ReturnType<typeof servedBy>>,
  ) =>
    readGit(tools, served, ["hash-object", "-t", "tree", "--stdin"]).pipe(
      Effect.map((tree) => tree.trim()),
    );

  /** The commit's files that `patterns` name; links and submodules count as not there. */
  const copiedFiles = Effect.fnUntraced(function* (
    tools: ProjectLayerTools,
    served: Effect.Success<ReturnType<typeof servedBy>>,
    commit: string,
    patterns: ReadonlySet<string>,
  ): Effect.fn.Return<ReadonlyArray<CopiedFile>, ProjectLayerError> {
    // Without a pathspec Git lists every file.
    if (patterns.size === 0) return [];
    yield* readGit(tools, served, ["ls-tree", "-r", "-t", "-z", commit], {
      within: {
        bytes: MAX_TREE_OUTPUT,
        error: new ProjectLayerError({
          step: "setup",
          reason:
            "The branch has too many files for a setup that copies some of them. One that copies none still works",
        }),
      },
    });
    const listed = yield* readGit(tools, served, [
      "diff-tree",
      "-r",
      "--raw",
      "--no-renames",
      "--no-abbrev",
      "-z",
      yield* emptyTreeOf(tools, served),
      commit,
      "--",
      ...Array.from(patterns, pathspecOf),
    ]);
    const files = Array.from(
      listed.matchAll(/:\d+ (\d+) \w+ (\w+) A\0([^\0]+)\0/gu),
      ([, mode = "", blob = "", file = ""]) => ({ mode, blob, path: file }),
    ).filter(({ mode }) => COPIED_MODES.has(mode));
    if (files.length > MAX_COPIED_FILES) return yield* tooManyFiles;
    if (files.length === 0) return files;
    const sizes = yield* readGit(
      tools,
      served,
      ["cat-file", "--batch-check=%(objectsize)", "--buffer"],
      { stdin: files.map(({ blob }) => `${blob}\n`).join("") },
    );
    const total = sizes
      .trimEnd()
      .split("\n")
      .reduce((sum, size) => sum + Number(size), 0);
    // `<id> missing`: a partial clone's.
    if (Number.isNaN(total)) {
      return yield* new ProjectLayerError({ step: "fetch", reason: PARTIAL_CLONE });
    }
    return total > MAX_COPIED_MIB * 1024 ** 2 ? yield* tooManyFiles : files;
  });

  /**
   * The setup a thread's branch starts with. Its key must name everything the setup can see of the
   * thread or its commit: equal keys share an image between any branches, a pull request's included.
   */
  const setupOf = Effect.fnUntraced(function* (
    repository: VmThreadRepository,
    tools: ProjectLayerTools,
    image: string,
    /** False for a new disk, which would keep another branch's setup for good. */
    existingDisk: boolean,
  ) {
    const setup = repository.setup;
    if (setup === undefined) return undefined;
    const { start: found, defaultBranch } = yield* setup.commits;
    const lost = new ProjectLayerError({
      step: "setup",
      setupProblem: "branch-missing",
      reason:
        "T3 Code can't find the thread's branch, which says what the setup is. If it was only just pushed, try again",
    });
    const start = found ?? (existingDisk ? defaultBranch : undefined);
    if (start === undefined) return yield* lost;
    const served = yield* servedBy(repository);
    const committed = yield* committedSetup(
      tools,
      served,
      start,
      found === undefined ? "the default branch" : "the thread's branch",
    );
    const { settings } = setup;
    if (committed === undefined && settings === undefined) {
      return found === undefined ? yield* lost : undefined;
    }
    const patterns = new Set([...(committed?.copy ?? []), ...(settings?.copy ?? [])]);
    const files = yield* copiedFiles(tools, served, start, patterns);
    const access = yield* setup.access;
    return {
      access,
      patterns,
      files,
      scripts: [
        ...(committed === undefined
          ? []
          : [{ name: F10_PROJECT_FILE_NAME, script: committed.run }]),
        ...(settings === undefined
          ? []
          : [{ name: "Project settings setup", script: settings.run }]),
      ],
      suffix: access.own ? ".own-setup" : ".setup",
      key: setupKey([
        SETUP_KEY_VERSION,
        setup.projectId,
        image,
        access.key,
        committed?.run ?? null,
        settings?.run ?? null,
        files.map(({ mode, blob, path: file }) => [file, mode, blob]),
      ]),
    };
  }, Effect.scoped);

  const inStaging = (staging: string) => {
    const workspace = path.join(staging, "workspace");
    const index = path.join(staging, "index");
    return {
      cwd: workspace,
      env: { ...env, GIT_WORK_TREE: workspace, GIT_INDEX_FILE: index },
    };
  };

  /** What a setup gets as its `/workspace`: `files` at their paths, and nothing else. */
  const stageFiles = Effect.fnUntraced(function* (
    repository: VmThreadRepository,
    staging: string,
    tools: ProjectLayerTools,
    files: ReadonlyArray<CopiedFile>,
  ) {
    const there = inStaging(staging);
    yield* fs.makeDirectory(there.cwd).pipe(Effect.mapError(storeError));
    if (files.length > 0) {
      const served = yield* servedBy(repository);
      // Git leaves out paths that would lead out of the folder or into a `.git`.
      yield* readGit(tools, served, ["update-index", "-z", "--index-info"], {
        ...there,
        stdin: files.map(({ mode, blob, path: file }) => `${mode} ${blob}\t${file}\0`).join(""),
      });
      // A copied `.gitattributes` would have Git rewrite the files, to many times their counted size.
      yield* readGit(
        tools,
        served,
        [
          `--attr-source=${yield* emptyTreeOf(tools, served)}`,
          "checkout-index",
          "--all",
          "--quiet",
        ],
        there,
      ).pipe(
        Effect.mapError((error) =>
          error.exitCode === GIT_USAGE
            ? new ProjectLayerError({
                step: "setup",
                reason: "Copying files for it needs Git 2.41 or later on this computer",
              })
            : error,
        ),
      );
    }
    return yield* squash(tools, there.cwd, staging);
  });

  /** For a failed setup's output: its patterns that no file of the commit matched, often a typo. */
  const unmatchedPatterns = Effect.fnUntraced(function* (
    repository: VmThreadRepository,
    staging: string,
    tools: ProjectLayerTools,
    patterns: ReadonlySet<string>,
  ) {
    const served = yield* servedBy(repository);
    const unmatched = yield* Effect.filter(
      patterns,
      (pattern) =>
        readGit(
          tools,
          served,
          ["ls-files", "-z", "--", pathspecOf(pattern)],
          inStaging(staging),
        ).pipe(Effect.map((files) => files === "")),
      { concurrency: 4 },
    );
    if (unmatched.length === 0) return "";
    const names = sanitizeGuestOutput(unmatched.join(", "));
    const shown =
      names.length > MAX_UNMATCHED_LENGTH ? `${names.slice(0, MAX_UNMATCHED_LENGTH)}…` : names;
    return `No file to copy matched: ${shown}\n`;
  });

  /** Makes a setup image, linked at `target` before the store has it, so no sweep takes it first. */
  const buildSetup = Effect.fn("ProjectLayers.buildSetup")(function* (
    repository: VmThreadRepository,
    store: string,
    tools: ProjectLayerTools,
    setup: ProjectLayerSetup,
    {
      access,
      patterns,
      files,
      scripts,
      key,
      suffix,
    }: NonNullable<Effect.Success<ReturnType<typeof setupOf>>>,
    target: string,
  ) {
    const staging = yield* makeStaging(store);
    const workspace = yield* stageFiles(repository, staging, tools, files);
    const output = path.join(staging, "setup.img");
    yield* setup.run({ workspace, scripts, output }).pipe(
      Effect.catchIf(
        ({ setupProblem }) => setupProblem === "script-failed" || setupProblem === "timed-out",
        (error) =>
          unmatchedPatterns(repository, staging, tools, patterns).pipe(
            Effect.timeout(UNMATCHED_TIMEOUT),
            Effect.orElseSucceed(() => ""),
            Effect.flatMap((unmatched) =>
              Effect.fail(
                new ProjectLayerError({
                  step: error.step,
                  setupProblem: error.setupProblem,
                  exitCode: error.exitCode,
                  reason: error.reason,
                  output: `${unmatched}${error.output ?? ""}`,
                }),
              ),
            ),
          ),
      ),
      Effect.andThen(fs.chmod(output, 0o444).pipe(Effect.mapError(storeError))),
      Effect.andThen(
        fs
          .link(output, target)
          .pipe(Effect.mapError((cause) => new ProjectLayerError({ step: "link", cause }))),
      ),
      Effect.onError(() => access.kept),
    );
    // Its key names the access it started with. Built partly with other access, it stays this thread's.
    if (!(yield* access.kept)) return;
    const stored = path.join(store, yield* newName(`-${sha256(setup.image)}-${key}${suffix}`));
    yield* fs.rename(output, stored).pipe(Effect.mapError(storeError));
  }, Effect.scoped);

  /** Only one name, the store's own: no thread links it. */
  const isUnlinked = (file: string) =>
    fs.stat(file).pipe(Effect.map((info) => Option.getOrUndefined(info.nlink) === 1n));

  /**
   * Removes a repository's layers and setup images that no thread links and no new disk would
   * get, and builds a stopped server left behind. Kept without a thread are the newest fresh layer,
   * and for each VM image, as servers sharing the home can have other ones, the newest few fresh
   * setup images: every change to a copied file makes another.
   */
  const sweepRepository = Effect.fn("ProjectLayers.sweepRepository")(function* (store: string) {
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fs.readDirectory(store);
    // One entry failing (another server removed it first) leaves the rest to sweep.
    for (const [index, name] of newestFirst(names, LAYER_NAME).entries()) {
      if (index === 0 && isFresh(name, now)) continue;
      const file = path.join(store, name);
      yield* isUnlinked(file).pipe(
        Effect.flatMap((unlinked) => (unlinked ? fs.remove(file) : Effect.void)),
        Effect.ignore,
      );
    }
    const keys = new Set<string>();
    const kept = new Map<string, number>();
    for (const name of newestFirst(names, SETUP_NAME)) {
      const file = path.join(store, name);
      const { image, key, own } = parseSetupName(name);
      yield* Effect.gen(function* () {
        if (yield* isUnlinked(file)) {
          const others = kept.get(image) ?? 0;
          // One made with a thread's own access goes with its last thread: few others would get it.
          const reusable = isFresh(name, now) && !own && !keys.has(key);
          if (!reusable || others >= MAX_UNLINKED_SETUPS) return yield* fs.remove(file);
          kept.set(image, others + 1);
        }
        keys.add(key);
      }).pipe(Effect.ignore);
    }
    for (const name of names.filter((entry) => entry.startsWith(BUILD_PREFIX))) {
      const build = path.join(store, name);
      yield* fs.stat(build).pipe(
        Effect.flatMap((info) => {
          const modified = Option.getOrUndefined(info.mtime)?.getTime() ?? now;
          return now - modified > Duration.toMillis(ABANDONED_BUILD_AGE)
            ? fs.remove(build, { recursive: true })
            : Effect.void;
        }),
        Effect.ignore,
      );
    }
  });

  /** The store's name for the file hard-linked at `target`, if it is one of the store's. */
  const storedNameOf = Effect.fnUntraced(function* (store: string, target: string) {
    const linked = yield* fs.stat(target);
    const names = yield* fs
      .readDirectory(store)
      .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([])));
    for (const name of names.filter((entry) => SETUP_NAME.test(entry))) {
      const info = yield* fs.stat(path.join(store, name)).pipe(Effect.option);
      if (
        Option.isSome(info) &&
        Option.getOrUndefined(info.value.ino) === Option.getOrUndefined(linked.ino) &&
        info.value.dev === linked.dev
      ) {
        return name;
      }
    }
    return undefined;
  });

  // Another server sharing this T3 home can sweep a file between the listing and the link.
  const retryOnceIfSwept = <A, R>(
    effect: Effect.Effect<A, ProjectLayerError | PlatformError.PlatformError, R>,
  ) =>
    effect.pipe(
      Effect.catchIf(
        (error) => error._tag === "PlatformError" && isNotFound(error),
        () => effect,
      ),
      Effect.catchTags({
        PlatformError: (cause) => new ProjectLayerError({ step: "link", cause }),
      }),
    );

  return {
    /**
     * Hard-links the layer for a new disk to `target`: the repository's newest fresh layer, or a
     * new one built from what the git route serves.
     */
    link: Effect.fn("ProjectLayers.link")(function* (input: {
      readonly repository: VmThreadRepository;
      readonly target: string;
      readonly tools: ProjectLayerTools;
    }) {
      const store = storeOf(input.repository);
      yield* withRepositoryLock(
        store,
        Effect.gen(function* () {
          // Left by a disk creation that never finished: no disk uses it.
          yield* fs
            .remove(input.target, { force: true })
            .pipe(Effect.mapError((cause) => new ProjectLayerError({ step: "link", cause })));
          const linkNewest = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const newest = newestFirst(
              yield* fs
                .readDirectory(store)
                .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([]))),
              LAYER_NAME,
            )[0];
            const layer =
              newest !== undefined && isFresh(newest, now)
                ? path.join(store, newest)
                : yield* build(input.repository, store, input.tools);
            yield* fs.link(layer, input.target);
          });
          yield* retryOnceIfSwept(linkNewest);
          // The layer a new build replaced goes once no thread links it.
          yield* sweepRepository(store).pipe(Effect.ignore);
        }),
      );
    }),

    /**
     * Hard-links the thread's setup image over `setup.image` to `target`, replacing any there:
     * the newest fresh one of the same setup, or a new one made with `setup`. Leaves no `target`
     * for a thread without a setup. A failure leaves the old one.
     */
    linkSetup: Effect.fn("ProjectLayers.linkSetup")(function* (input: {
      readonly repository: VmThreadRepository;
      readonly target: string;
      /** Whether the thread's disk was made before, with a setup of its own. */
      readonly existingDisk: boolean;
      readonly tools: ProjectLayerTools;
      readonly setup: ProjectLayerSetup;
    }) {
      const store = storeOf(input.repository);
      const linkError = (cause: PlatformError.PlatformError) =>
        new ProjectLayerError({ step: "link", cause });
      // Replaced in one step, so a failed build leaves a thread's old image in place.
      const pending = `${input.target}.pending`;
      /** Links one for the thread's access as it starts; false if that is no longer its access. */
      const linkOnce = Effect.gen(function* () {
        yield* fs.remove(pending, { force: true }).pipe(Effect.mapError(linkError));
        const setup = yield* setupOf(
          input.repository,
          input.tools,
          input.setup.image,
          input.existingDisk,
        );
        if (setup === undefined) {
          yield* fs.remove(input.target, { force: true }).pipe(Effect.mapError(linkError));
          return true;
        }
        const linkNewest = withRepositoryLock(
          store,
          retryOnceIfSwept(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              const newest = newestFirst(
                yield* fs
                  .readDirectory(store)
                  .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([]))),
                SETUP_NAME,
              ).find((name) => parseSetupName(name).key === setup.key);
              if (newest === undefined || !isFresh(newest, now)) return false;
              yield* fs.link(path.join(store, newest), pending);
              return true;
            }),
          ),
        );
        // A build holds only its own setup's lock: other disks of the repository go on meanwhile.
        if (!(yield* linkNewest)) {
          yield* withRepositoryLock(
            `${store}\0${setup.key}`,
            Effect.gen(function* () {
              if (yield* linkNewest) return;
              yield* buildSetup(input.repository, store, input.tools, input.setup, setup, pending);
            }),
          );
        }
        return yield* withRepositoryLock(
          store,
          Effect.gen(function* () {
            // Waiting for a build, this thread's or another's, takes minutes.
            const access = yield* input.repository.setup?.access ?? Effect.undefined;
            if (access?.key !== setup.access.key) return false;
            yield* fs.rename(pending, input.target).pipe(Effect.mapError(linkError));
            yield* sweepRepository(store).pipe(Effect.ignore);
            return true;
          }),
        );
      });
      while (!(yield* linkOnce)) {
        yield* Effect.logInfo(
          "A thread's access changed while its VM setup was made; starting over",
        );
      }
    }),

    /**
     * Whether the setup image linked at `target` was made over `image`; a setup image is never
     * booted over another image than its own.
     */
    setupMadeOver: Effect.fn("ProjectLayers.setupMadeOver")(function* (input: {
      readonly target: string;
      readonly image: string;
    }) {
      // Without the repository, which a VM's thread may have lost: a name in any store.
      const stores = yield* fs
        .readDirectory(options.directory)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const store of stores) {
        const name = yield* storedNameOf(path.join(options.directory, store), input.target).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (name !== undefined) return parseSetupName(name).image === sha256(input.image);
      }
      return false;
    }),

    /** The store a repository's layers and setup images are in. */
    storeOf,

    /**
     * Sweeps every repository's layers; see `sweepRepository`. A repository busy with a build is
     * left to that build's own sweep.
     */
    sweep: Effect.gen(function* () {
      const repositories = yield* fs
        .readDirectory(options.directory)
        .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([])));
      for (const name of repositories) {
        const store = path.join(options.directory, name);
        yield* lockOf(store).withPermitsIfAvailable(1)(sweepRepository(store).pipe(Effect.ignore));
      }
    }).pipe(Effect.ignore, Effect.withSpan("ProjectLayers.sweep")),
  };
});
