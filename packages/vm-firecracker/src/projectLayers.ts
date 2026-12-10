/**
 * Project layers: read-only squashfs images of a project's repository and checkout, the shared
 * lower layer of `/workspace` in its VM threads. Each thread directory hard-links its layer before
 * its data disk exists and until it's gone, so the link count is the layer's reference count.
 */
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

import { configEnv, hiddenRefsConfig, VM_GIT_REMOTE_URL } from "./gitRoute.ts";
import { shortHash, type VmThreadRepository } from "./VmRuntime.ts";

/** In a thread's directory: the hard link to the layer its data disk was made over. */
export const THREAD_LAYER_FILE = "layer.sqfs";

/** A new disk gets its project's newest layer while it is younger than this, or a new one. */
export const LAYER_REUSE_TIME = Duration.days(7);
// A build directory this old was left by a server that stopped mid-build.
const ABANDONED_BUILD_AGE = Duration.hours(1);
const BUILD_PREFIX = ".build-";
const LAYER_NAME = /^(\d{13})-[0-9a-f]{6}\.sqfs$/u;
// The guest image's `agent`, who owns the files of a clone it makes itself.
const GUEST_UID = "1000";
const GUEST_CONFIG = [
  ["core.checkStat", "minimal"],
  ["core.trustctime", "false"],
  ["core.preloadIndex", "false"],
] as const;
const OUTPUT_TAIL = 4096;
const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

// Only what the route would serve, read as a guest's clone would be: no host or user config
// (filters, hooks, templates), and nothing in the layer naming the host repository.
const BUILD_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ...hiddenRefsConfig("uploadpack"),
  ["core.hooksPath", "/dev/null"],
  ["core.logAllRefUpdates", "false"],
  ["gc.auto", "0"],
  ["maintenance.auto", "false"],
];

export class ProjectLayerError extends Schema.TaggedError<ProjectLayerError>()(
  "ProjectLayerError",
  {
    step: Schema.Literals(["init", "fetch", "checkout", "squash", "store", "link"]),
    exitCode: Schema.optional(Schema.Number),
    /** The end of the failed command's output. */
    output: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const exit = this.exitCode === undefined ? "" : ` (exit code ${this.exitCode})`;
    return `Building the project layer for a VM thread failed at ${this.step}${exit}.`;
  }
}

export interface ProjectLayerTools {
  readonly git: string;
  readonly mksquashfs: string;
}

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

export const makeProjectLayers = Effect.fnUntraced(function* (options: {
  /** `<T3 home>/vm/layers`: one directory per repository, holding its layers. */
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
  const withRepositoryLock = <A, E, R>(repository: string, effect: Effect.Effect<A, E, R>) => {
    let lock = locks.get(repository);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      locks.set(repository, lock);
    }
    return Semaphore.withPermit(lock, effect);
  };

  const builtAt = (name: string) => Number(LAYER_NAME.exec(name)?.[1]);
  const isFresh = (name: string, now: number) =>
    now - builtAt(name) < Duration.toMillis(LAYER_REUSE_TIME);

  const newestFirst = (names: ReadonlyArray<string>) =>
    names
      .filter((name) => LAYER_NAME.test(name))
      .sort()
      .reverse();

  const run = Effect.fnUntraced(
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
      if (exitCode !== 0) return yield* new ProjectLayerError({ step, exitCode, output });
    },
    Effect.scoped,
    (effect, step) =>
      effect.pipe(
        Effect.catchTags({ PlatformError: (cause) => new ProjectLayerError({ step, cause }) }),
      ),
  );

  const build = Effect.fn("ProjectLayers.build")(function* (
    repository: VmThreadRepository,
    repositoryDirectory: string,
    tools: ProjectLayerTools,
  ) {
    yield* fs
      .makeDirectory(repositoryDirectory, { recursive: true, mode: 0o700 })
      .pipe(Effect.mapError((cause) => new ProjectLayerError({ step: "store", cause })));
    const staging = yield* fs
      .makeTempDirectoryScoped({ directory: repositoryDirectory, prefix: BUILD_PREFIX })
      .pipe(Effect.mapError((cause) => new ProjectLayerError({ step: "store", cause })));
    const checkout = path.join(staging, "workspace");
    yield* run("init", tools.git, ["init", "--quiet", "--template=", checkout], staging);
    yield* run("init", tools.git, ["remote", "add", "origin", VM_GIT_REMOTE_URL], checkout);
    // A fetch from a path, unlike a local clone, goes through upload-pack and its hidden refs.
    yield* run(
      "fetch",
      tools.git,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        repository.gitDirectory,
        "+refs/heads/*:refs/remotes/origin/*",
      ],
      checkout,
    );
    // Detached, with no local branch: each thread checks out its own branch over it.
    yield* run(
      "checkout",
      tools.git,
      ["checkout", "--quiet", "--detach", `refs/remotes/origin/${repository.branch}`],
      checkout,
    );
    // The guest sees these files through squashfs and overlayfs: other inode numbers, owners and
    // ctimes, and mtimes in whole seconds. Checked by size and mtime only, and refreshed a second
    // after the files (coarse file times included), the index stays valid there. squashfs caches
    // only a few metadata blocks, which git's parallel index preload thrashes (10x slower cold).
    for (const [key, value] of GUEST_CONFIG) {
      yield* run("checkout", tools.git, ["config", key, value], checkout);
    }
    yield* Effect.sleep("1100 millis");
    yield* run("checkout", tools.git, ["update-index", "-q", "--refresh"], checkout);
    const image = path.join(staging, "layer.sqfs");
    return yield* Effect.gen(function* () {
      // It names the host repository.
      yield* fs.remove(path.join(checkout, ".git", "FETCH_HEAD"), { force: true });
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
      yield* fs.chmod(image, 0o444);
      const suffix = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
      const now = yield* Clock.currentTimeMillis;
      const layer = path.join(
        repositoryDirectory,
        `${String(now).padStart(13, "0")}-${suffix}.sqfs`,
      );
      yield* fs.rename(image, layer);
      return layer;
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => new ProjectLayerError({ step: "store", cause }),
      }),
    );
  }, Effect.scoped);

  /**
   * Removes a repository's layers that no thread links and no new disk would get (all but its
   * newest fresh one), and builds a stopped server left behind.
   */
  const sweepRepository = Effect.fn("ProjectLayers.sweepRepository")(function* (
    repositoryDirectory: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const names = yield* fs.readDirectory(repositoryDirectory);
    // One entry failing (another server removed it first) leaves the rest to sweep.
    for (const [index, name] of newestFirst(names).entries()) {
      if (index === 0 && isFresh(name, now)) continue;
      const file = path.join(repositoryDirectory, name);
      yield* fs.stat(file).pipe(
        Effect.flatMap((info) =>
          Option.getOrUndefined(info.nlink) === 1n ? fs.remove(file) : Effect.void,
        ),
        Effect.ignore,
      );
    }
    for (const name of names.filter((entry) => entry.startsWith(BUILD_PREFIX))) {
      const build = path.join(repositoryDirectory, name);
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
      const repositoryDirectory = path.join(
        options.directory,
        shortHash(input.repository.gitDirectory),
      );
      yield* withRepositoryLock(
        repositoryDirectory,
        Effect.gen(function* () {
          // Left by a disk creation that never finished: no disk uses it.
          yield* fs
            .remove(input.target, { force: true })
            .pipe(Effect.mapError((cause) => new ProjectLayerError({ step: "link", cause })));
          const linkNewest = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const [newest] = newestFirst(
              yield* fs
                .readDirectory(repositoryDirectory)
                .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([]))),
            );
            const layer =
              newest !== undefined && isFresh(newest, now)
                ? path.join(repositoryDirectory, newest)
                : yield* build(input.repository, repositoryDirectory, input.tools);
            yield* fs.link(layer, input.target);
          });
          yield* linkNewest.pipe(
            // Another server sharing this T3 home can sweep the layer between the listing and here.
            Effect.catchIf(
              (error) => error._tag === "PlatformError" && isNotFound(error),
              () => linkNewest,
            ),
            Effect.catchTags({
              PlatformError: (cause) => new ProjectLayerError({ step: "link", cause }),
            }),
          );
          // The layer a new build replaced goes once no thread links it.
          yield* sweepRepository(repositoryDirectory).pipe(Effect.ignore);
        }),
      );
    }),

    /**
     * Hard-links a copy of `source`, a layer from another store, to `target`. Copies keep the
     * source's build time in their name, so threads moving with the same layer share one copy.
     */
    adopt: Effect.fn("ProjectLayers.adopt")(function* (input: {
      readonly repository: VmThreadRepository;
      readonly source: string;
      readonly target: string;
    }) {
      const repositoryDirectory = path.join(
        options.directory,
        shortHash(input.repository.gitDirectory),
      );
      yield* withRepositoryLock(
        repositoryDirectory,
        Effect.gen(function* () {
          yield* fs.remove(input.target, { force: true });
          const source = yield* fs.stat(input.source);
          const builtAt = String(Option.getOrUndefined(source.mtime)?.getTime() ?? 0).padStart(
            13,
            "0",
          );
          yield* fs.makeDirectory(repositoryDirectory, { recursive: true, mode: 0o700 });
          const names = yield* fs.readDirectory(repositoryDirectory);
          for (const name of newestFirst(names).filter((entry) => entry.startsWith(builtAt))) {
            const candidate = path.join(repositoryDirectory, name);
            const same = yield* fs.stat(candidate).pipe(
              Effect.map((info) => info.size === source.size),
              Effect.orElseSucceed(() => false),
            );
            if (same && (yield* Effect.isSuccess(fs.link(candidate, input.target)))) return;
          }
          const staging = yield* fs.makeTempDirectoryScoped({
            directory: repositoryDirectory,
            prefix: BUILD_PREFIX,
          });
          const copy = path.join(staging, THREAD_LAYER_FILE);
          yield* fs.copyFile(input.source, copy);
          yield* fs.chmod(copy, 0o444);
          const suffix = (yield* Random.nextIntBetween(0, 0xffffff)).toString(16).padStart(6, "0");
          const layer = path.join(repositoryDirectory, `${builtAt}-${suffix}.sqfs`);
          yield* fs.rename(copy, layer);
          yield* fs.link(layer, input.target);
        }).pipe(
          Effect.scoped,
          Effect.catchTags({
            PlatformError: (cause) => new ProjectLayerError({ step: "store", cause }),
          }),
        ),
      );
    }),

    /** Sweeps every repository's layers; see `sweepRepository`. */
    sweep: Effect.gen(function* () {
      const repositories = yield* fs
        .readDirectory(options.directory)
        .pipe(Effect.catchIf(isNotFound, () => Effect.succeed([])));
      for (const name of repositories) {
        const repositoryDirectory = path.join(options.directory, name);
        yield* withRepositoryLock(
          repositoryDirectory,
          sweepRepository(repositoryDirectory).pipe(Effect.ignore),
        );
      }
    }).pipe(Effect.ignore, Effect.withSpan("ProjectLayers.sweep")),
  };
});
