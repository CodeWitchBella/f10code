// oxlint-disable effecttsgo/node-builtin-import -- a synchronous SHA-256 for setup image names.
/**
 * Project layers: read-only squashfs images of a project's repository and checkout, the shared
 * lower layer of `/workspace` in its VM threads, and setup images of what the project's setup
 * changed in the guest's root. Each thread directory hard-links its layer (and setup image) while
 * it needs it, so the link count is the file's reference count.
 */
import * as NodeCrypto from "node:crypto";

import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { configEnv, VM_GIT_REMOTE_URL } from "./gitRoute.ts";
import { shortHash, type VmThreadRepository } from "./VmRuntime.ts";

/** In a thread's directory: the hard link to the layer its data disk was made over. */
export const THREAD_LAYER_FILE = "layer.sqfs";
/** In a thread's directory: the hard link to its project's setup image, when it has one. */
export const THREAD_SETUP_FILE = "setup.img";
/** The repository's own setup, read at the commit its image is made from. */
export const COMMITTED_SETUP_SCRIPT = ".f10/vm-setup.sh";

/** A new disk gets its project's newest layer while it is younger than this, or a new one. */
export const LAYER_REUSE_TIME = Duration.days(7);
// A build directory this old was left by a server that stopped mid-build: longer than a setup
// build's boot, run and capture timeouts together.
const ABANDONED_BUILD_AGE = Duration.hours(2);
const BUILD_PREFIX = ".build-";
const LAYER_NAME = /^(\d{13})-[0-9a-f]{6}\.sqfs$/u;
// Built at, a random suffix, the image it was made over, its key, and whether it is a branch's own.
const SETUP_NAME = /^(\d{13})-[0-9a-f]{6}-([0-9a-f]{64})-([0-9a-f]{64})\.(?:branch-)?setup$/u;
const BRANCH_SETUP_SUFFIX = ".branch-setup";
const sha256 = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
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
      Schema.Literals(["branch-missing", "script-failed", "timed-out"]),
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

/** How a store gets a project's setup image: made in a VM over the image, never on the host. */
export interface ProjectLayerSetup {
  /** What the setup runs over, the VM image: a new one means a new setup image. */
  readonly image: string;
  /**
   * Runs the committed script in `workspace`, then `script`, in a VM over the image, and leaves
   * the image of what they changed at `output`, which the host never reads.
   */
  readonly run: (input: {
    readonly workspace: string;
    readonly script: string | undefined;
    readonly output: string;
  }) => Effect.Effect<void, ProjectLayerError>;
}

export interface ProjectLayerTools {
  readonly git: string;
  readonly mksquashfs: string;
}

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
  const setupKeyOf = (name: string) => SETUP_NAME.exec(name)?.[3];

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

  /**
   * A squashfs, in a scoped build directory of `store`: of what the git route serves, checked out at
   * its default branch, or of only the commit `at` and its history.
   */
  const stage = Effect.fnUntraced(function* (
    repository: VmThreadRepository,
    store: string,
    tools: ProjectLayerTools,
    at?: string,
  ) {
    yield* fs
      .makeDirectory(store, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError(storeError));
    const staging = yield* fs
      .makeTempDirectoryScoped({ directory: store, prefix: BUILD_PREFIX })
      .pipe(Effect.mapError(storeError));
    const checkout = path.join(staging, "workspace");
    const image = path.join(staging, "layer.sqfs");
    yield* run("init", tools.git, ["init", "--quiet", "--template=", checkout], staging);
    yield* run("init", tools.git, ["remote", "add", "origin", VM_GIT_REMOTE_URL], checkout);
    const served = yield* repository.served.pipe(
      Effect.mapError((cause) => new ProjectLayerError({ step: "fetch", cause })),
    );
    if (served === undefined) return yield* new ProjectLayerError({ step: "fetch" });
    const commit = at ?? served.commit;
    yield* run(
      "fetch",
      tools.git,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        served.directory,
        // A setup's image may be for other branches than those served, so it sees none of them.
        at ?? "+refs/heads/*:refs/remotes/origin/*",
      ],
      checkout,
    ).pipe(
      Effect.mapError((error) =>
        served.partial === true
          ? new ProjectLayerError({ step: "fetch", reason: PARTIAL_CLONE, cause: error })
          : error,
      ),
    );
    // Detached, with no local branch: each thread checks out its own branch over it.
    yield* run("checkout", tools.git, ["checkout", "--quiet", "--detach", commit], checkout);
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
    yield* run(
      "squash",
      tools.mksquashfs,
      [
        checkout,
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
    return { staging, image };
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
    const { image } = yield* stage(repository, store, tools);
    const layer = path.join(store, yield* newName(".sqfs"));
    yield* fs.rename(image, layer).pipe(Effect.mapError(storeError));
    return layer;
  }, Effect.scoped);

  /** The commit's setup script, as its content's id; undefined when it has none. */
  const committedScript = Effect.fnUntraced(function* (
    repository: VmThreadRepository,
    tools: ProjectLayerTools,
    commit: string,
  ) {
    const { exitCode, output } = yield* capture(
      "setup",
      tools.git,
      [
        "--git-dir",
        repository.gitDirectory,
        "rev-parse",
        "--verify",
        "--quiet",
        `${commit}:${COMMITTED_SETUP_SCRIPT}`,
      ],
      "/",
    );
    if (exitCode === 0) return output.trim();
    // `--verify --quiet` exits 1, silently, for a path the commit doesn't have.
    if (exitCode === 1) return undefined;
    return yield* new ProjectLayerError({ step: "fetch", exitCode, output });
  });

  /**
   * The setup a thread's branch starts with. With the default branch's script it is made from that
   * branch's commit, and shared. Any other is only for threads that start at its very commit: a
   * script can run other files, so itself it doesn't say what is in the image. Where the branch is
   * nowhere to be found, an existing disk gets the default branch's, if that has one.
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
    const script = yield* committedScript(repository, tools, start);
    if (script === undefined && !setup.script) return found === undefined ? yield* lost : undefined;
    const shared =
      defaultBranch !== undefined &&
      (yield* committedScript(repository, tools, defaultBranch)) === script;
    const access = yield* setup.access;
    return {
      access,
      commit: shared ? defaultBranch : start,
      suffix: shared && !access.own ? ".setup" : BRANCH_SETUP_SUFFIX,
      key: sha256(
        [
          setup.projectId,
          image,
          script ?? "",
          setup.script ?? "",
          shared ? "" : start,
          access.key,
        ].join("\0"),
      ),
    };
  });

  /** Makes a setup image, linked at `target` before the store has it, so no sweep takes it first. */
  const buildSetup = Effect.fn("ProjectLayers.buildSetup")(function* (
    repository: VmThreadRepository,
    store: string,
    tools: ProjectLayerTools,
    setup: ProjectLayerSetup,
    { access, commit, key, suffix }: NonNullable<Effect.Success<ReturnType<typeof setupOf>>>,
    target: string,
  ) {
    const { staging, image } = yield* stage(repository, store, tools, commit);
    const output = path.join(staging, "setup.img");
    yield* setup.run({ workspace: image, script: repository.setup?.script, output }).pipe(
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

  const removeUnlinked = (file: string) =>
    fs
      .stat(file)
      .pipe(
        Effect.flatMap((info) =>
          Option.getOrUndefined(info.nlink) === 1n ? fs.remove(file) : Effect.void,
        ),
      );

  /**
   * Removes a repository's layers and setup images that no thread links and no new disk would
   * get (all but the newest fresh layer, and the newest fresh image of each shared setup), and
   * builds a stopped server left behind. A setup's key holds the image it runs over, so servers
   * sharing the home with other images keep their own.
   */
  const sweepRepository = Effect.fn("ProjectLayers.sweepRepository")(function* (store: string) {
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fs.readDirectory(store);
    const kept = new Set<string | undefined>();
    // One entry failing (another server removed it first) leaves the rest to sweep.
    for (const [pattern, keyOf] of [
      [LAYER_NAME, () => undefined],
      [SETUP_NAME, setupKeyOf],
    ] as const) {
      kept.clear();
      for (const name of newestFirst(names, pattern)) {
        const key = keyOf(name);
        if (!kept.has(key)) {
          kept.add(key);
          // A branch's own image goes with the last thread on it: few others would ever get it.
          if (isFresh(name, now) && !name.endsWith(BRANCH_SETUP_SUFFIX)) continue;
        }
        yield* removeUnlinked(path.join(store, name)).pipe(Effect.ignore);
      }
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
              ).find((name) => setupKeyOf(name) === setup.key);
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
        if (name !== undefined) return SETUP_NAME.exec(name)?.[2] === sha256(input.image);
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
