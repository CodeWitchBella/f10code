/**
 * Downloads the VM image (the pinned files, and the root filesystem CI built from this server's
 * guest files) into this server's own image folder on the first VM start, and completes it when
 * it isn't: VM starts wait, so a server never boots an image made for another version.
 */
import type { VmImageStatus } from "@t3tools/contracts/vm";
import {
  BUNDLED_ROOTFS,
  buildGuestImage,
  GUEST_IMAGE_BUNDLED,
  GUEST_IMAGE_FILES,
  type GuestImageFile,
  guestImageInputs,
  guestImageSources,
  imageDirectoryFor,
  type RootfsPin,
  staleGuestImageFiles,
  VM_HOST_BINARIES,
  VM_ROOTFS_BASE_URL,
  vmImagesDirectory,
} from "@t3tools/vm-firecracker/image";
import { HOST_FILES_BUNDLED, vmHostFiles } from "@t3tools/host-files/manifest";
import { SandboxMode } from "@t3tools/shared/SandboxMode";
import { VmImageGate } from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";

type BuildServices =
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest;

export class VmImageUpdateError extends Schema.TaggedError<VmImageUpdateError>()(
  "VmImageUpdateError",
  { detail: Schema.String, log: Schema.String },
) {
  override get message(): string {
    return `Downloading the VM image failed: ${this.detail} ${this.log} has the details.`;
  }
}

type State =
  | { readonly _tag: "idle" }
  | { readonly _tag: "building"; readonly done: Deferred.Deferred<void, VmImageUpdateError> }
  // Availability checks leave it for the next VM start (or restart) to retry.
  | {
      readonly _tag: "failed";
      readonly inputs: string;
      readonly detail: string;
      readonly log: string;
    };

export class VmImageUpdater extends Context.Service<
  VmImageUpdater,
  {
    /**
     * The image's status for availability, starting a build when a file is stale. A missing image
     * waits for a VM start.
     */
    readonly status: Effect.Effect<VmImageStatus | undefined>;
    /**
     * What a VM start waits for: nothing while the image is current, otherwise its download (a
     * failed one runs again).
     */
    readonly gate: Effect.Effect<Effect.Effect<void, VmImageUpdateError> | undefined>;
    /** The running build's download so far, in percent; undefined while unknown. */
    readonly progress: Stream.Stream<number | undefined>;
    /** Each build's start and end, from now on. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    /** Whether VM starts fetch a missing image; otherwise it is the user's (`vp run vm:image`). */
    readonly buildsMissing: boolean;
  }
>()("t3/vm/VmImageUpdater") {}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

export const make = Effect.fn("VmImageUpdater.make")(function* (options: {
  readonly baseDir: string;
  /** The root filesystem to download. */
  readonly rootfs: RootfsPin;
  /** Where CI publishes root filesystems. */
  readonly rootfsBaseUrl?: string;
  readonly build?: (
    input: Parameters<typeof buildGuestImage>[0],
  ) => Effect.Effect<unknown, Effect.Error<ReturnType<typeof buildGuestImage>>, BuildServices>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const buildContext = yield* Effect.context<BuildServices>();
  const build = options.build ?? buildGuestImage;
  const state = yield* Ref.make<State>({ _tag: "idle" });
  const progress = yield* SubscriptionRef.make<number | undefined>(undefined);
  const changes = yield* PubSub.unbounded<void>();
  const shipped: ReadonlySet<GuestImageFile> = new Set(
    (yield* SandboxMode) ? VM_HOST_BINARIES : [],
  );
  // A sandboxed server boots the Flatpak's own launcher, bwrap and Firecracker.
  const imageFiles = GUEST_IMAGE_FILES.filter((name) => !shipped.has(name));

  // Whether this home has any image yet, such as one an earlier version of this server used.
  const hasAnyImage = Effect.gen(function* () {
    const root = vmImagesDirectory(options.baseDir, path);
    const entries = yield* fs
      .readDirectory(root)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    if (entries.includes("rootfs.ext4")) return true;
    for (const entry of entries) {
      const file = path.join(root, entry, "rootfs.ext4");
      if (yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false))) return true;
    }
    return false;
  });

  // What the image needs: undefined when it is current.
  const inspect = Effect.gen(function* () {
    const sources = yield* guestImageSources;
    const hostFiles = yield* vmHostFiles;
    const inputs = yield* guestImageInputs(sources, hostFiles);
    const directory = yield* imageDirectoryFor(options.baseDir, inputs);
    // A new version's folder downloads in the background, as an update; only a home without any
    // image waits for a VM start.
    const missing =
      !(yield* fs.exists(path.join(directory, "rootfs.ext4"))) && !(yield* hasAnyImage);
    const files = yield* staleGuestImageFiles(directory, inputs, imageFiles);
    if (files.length === 0) return undefined;
    return {
      directory,
      missing,
      sources,
      hostFiles,
      inputs,
      files,
      key: imageFiles.map((name) => inputs[name]).join(""),
    };
  }).pipe(Effect.provideContext(buildContext));
  type Stale = NonNullable<Effect.Success<typeof inspect>>;

  // Starts a build unless one runs; either way, the build to wait for.
  const start = Effect.fnUntraced(function* (stale: Stale) {
    const done = yield* Deferred.make<void, VmImageUpdateError>();
    const [running, started] = yield* Ref.modify(
      state,
      (previous): [readonly [Deferred.Deferred<void, VmImageUpdateError>, boolean], State] =>
        previous._tag === "building"
          ? [[previous.done, false], previous]
          : [[done, true], { _tag: "building", done }],
    );
    if (!started) return running;
    yield* SubscriptionRef.set(progress, undefined);
    yield* PubSub.publish(changes, undefined);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* fs.makeDirectory(stale.directory, { recursive: true });
        const log = yield* fs.open(path.join(stale.directory, "build.log"), { flag: "w" });
        yield* build({
          directory: stale.directory,
          files: stale.files,
          inputs: stale.inputs,
          sources: stale.sources,
          hostFiles: stale.hostFiles,
          rootfs: {
            download: options.rootfs,
            baseUrl: options.rootfsBaseUrl ?? VM_ROOTFS_BASE_URL,
          },
          output: (chunk) => log.writeAll(chunk).pipe(Effect.ignore),
          onProgress: (percent) => SubscriptionRef.set(progress, percent),
        });
      }),
    ).pipe(
      Effect.provideContext(buildContext),
      Effect.matchCauseEffect({
        onSuccess: () =>
          Ref.set(state, { _tag: "idle" }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        onFailure: (cause) => {
          const detail = describe(cause);
          const log = path.join(stale.directory, "build.log");
          return Effect.logWarning("Downloading the VM image failed", cause).pipe(
            Effect.andThen(Ref.set(state, { _tag: "failed", inputs: stale.key, detail, log })),
            Effect.andThen(Deferred.fail(done, new VmImageUpdateError({ detail, log }))),
          );
        },
      }),
      Effect.andThen(PubSub.publish(changes, undefined)),
      Effect.forkIn(scope),
    );
    return done;
  });

  return VmImageUpdater.of({
    status: Effect.gen(function* () {
      const stale = yield* inspect;
      if (stale === undefined) return undefined;
      const current = yield* Ref.get(state);
      if (current._tag === "building") {
        return { status: stale.missing ? "building" : "updating" } satisfies VmImageStatus;
      }
      if (current._tag === "failed" && current.inputs === stale.key) {
        return {
          status: "failed",
          detail: current.detail,
          log: current.log,
        } satisfies VmImageStatus;
      }
      if (stale.missing) return { status: "missing" } satisfies VmImageStatus;
      yield* start(stale);
      return { status: "updating" } satisfies VmImageStatus;
    }).pipe(
      Effect.tapCause((cause) => Effect.logWarning("Checking the VM image failed", cause)),
      Effect.orElseSucceed(() => undefined),
      Effect.withSpan("VmImageUpdater.status"),
    ),
    gate: Effect.gen(function* () {
      const stale = yield* inspect.pipe(
        Effect.tapCause((cause) => Effect.logWarning("Checking the VM image failed", cause)),
        Effect.orElseSucceed(() => undefined),
      );
      if (stale === undefined) return undefined;
      const current = yield* Ref.get(state);
      if (current._tag === "building") return Deferred.await(current.done);
      return Deferred.await(yield* start(stale));
    }).pipe(Effect.withSpan("VmImageUpdater.gate")),
    progress: SubscriptionRef.changes(progress),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    buildsMissing: true,
  });
});

const inert = VmImageUpdater.of({
  status: Effect.undefined,
  gate: Effect.undefined,
  progress: Stream.empty,
  subscribeChanges: Effect.succeed(Stream.empty),
  buildsMissing: false,
});

/**
 * Only a packaged server downloads its image. A dev server's guest files can be ones CI never
 * built, so `vp run vm:image` builds its folder; so does a bundle built without host files or
 * a root filesystem's sha256.
 */
export const layer = Layer.effect(
  VmImageUpdater,
  Effect.gen(function* () {
    if (!GUEST_IMAGE_BUNDLED || !HOST_FILES_BUNDLED || BUNDLED_ROOTFS === undefined) return inert;
    return yield* make({
      baseDir: (yield* ServerConfig.ServerConfig).baseDir,
      rootfs: BUNDLED_ROOTFS,
    });
  }),
);

/** Holds VM starts for the image; provide it to the VM runtime layer. */
export const layerGate = Layer.effect(
  VmImageGate,
  Effect.gen(function* () {
    const updater = yield* VmImageUpdater;
    return {
      buildsMissing: updater.buildsMissing,
      wait: updater.gate,
      progress: updater.progress,
    };
  }),
);
