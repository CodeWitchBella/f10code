/**
 * Builds the VM image and keeps it current. The first VM start builds a missing image, so a server
 * nobody starts a VM on never downloads or builds one. Once an update changes what it is made
 * from, its stale files are rebuilt in the background and VM starts wait for the build, so a
 * server never boots an image made for another version.
 */
import type { VmImageStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildGuestImage,
  findGuestImageBuildTools,
  GUEST_IMAGE_BUNDLED,
  GUEST_IMAGE_FILES,
  type GuestImageBuildTools,
  type GuestImageFile,
  guestImageInputs,
  guestImageSources,
  staleGuestImageFiles,
  vmImagesDirectory,
} from "@t3tools/vm-firecracker/image";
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
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";

type BuildServices =
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest;

export class VmImageUpdateError extends Schema.TaggedError<VmImageUpdateError>()(
  "VmImageUpdateError",
  {
    /** The build's error, or the name of the tool it needs. */
    detail: Schema.String,
    missingTool: Schema.Boolean,
  },
) {
  override get message(): string {
    return this.missingTool
      ? `Building the VM image needs ${this.detail} on this server.`
      : `Building the VM image failed: ${this.detail} build.log in the images folder has the details.`;
  }
}

type State =
  | { readonly _tag: "idle" }
  | { readonly _tag: "building"; readonly done: Deferred.Deferred<void, VmImageUpdateError> }
  // Availability checks leave it for the next VM start (or restart) to retry.
  | { readonly _tag: "failed"; readonly inputs: string; readonly detail: string };

export class VmImageUpdater extends Context.Service<
  VmImageUpdater,
  {
    /**
     * The image's status for availability, starting a build when a file is stale. A missing image
     * waits for a VM start.
     */
    readonly status: Effect.Effect<VmImageStatus | undefined>;
    /**
     * What a VM start waits for: nothing while the image is current, otherwise its build (a
     * failed one runs again). Fails when no build can run.
     */
    readonly gate: Effect.Effect<
      Effect.Effect<void, VmImageUpdateError> | undefined,
      VmImageUpdateError
    >;
    /** Each build's start and end, from now on. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
    /** Whether VM starts build a missing image; otherwise it is the user's (`vp run vm:image`). */
    readonly buildsMissing: boolean;
  }
>()("t3/vm/VmImageUpdater") {}

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

export const make = Effect.fn("VmImageUpdater.make")(function* (options: {
  readonly baseDir: string;
  readonly build?: (
    input: Parameters<typeof buildGuestImage>[0],
  ) => Effect.Effect<unknown, Effect.Error<ReturnType<typeof buildGuestImage>>, BuildServices>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const scope = yield* Effect.scope;
  const buildContext = yield* Effect.context<BuildServices>();
  const build = options.build ?? buildGuestImage;
  const state = yield* Ref.make<State>({ _tag: "idle" });
  const changes = yield* PubSub.unbounded<void>();

  // What the image needs: undefined when it is current.
  const inspect = Effect.gen(function* () {
    const directory = vmImagesDirectory(options.baseDir, path);
    const missing = !(yield* fs.exists(path.join(directory, "rootfs.ext4")));
    const sources = yield* guestImageSources;
    const inputs = yield* guestImageInputs(sources);
    const files = yield* staleGuestImageFiles(directory, inputs);
    if (files.length === 0) return undefined;
    const found = files.includes("rootfs.ext4")
      ? yield* findGuestImageBuildTools(environment.PATH)
      : undefined;
    return {
      directory,
      missing,
      sources,
      inputs,
      files,
      key: GUEST_IMAGE_FILES.map((name) => inputs[name]).join(""),
      tools: found === undefined || "tools" in found ? { tools: found?.tools } : found,
    };
  }).pipe(Effect.provideContext(buildContext));
  type Stale = NonNullable<Effect.Success<typeof inspect>>;

  // Starts a build unless one runs; either way, the build to wait for.
  const start = Effect.fnUntraced(function* (
    stale: Stale,
    tools: GuestImageBuildTools | undefined,
    files: ReadonlyArray<GuestImageFile>,
  ) {
    const done = yield* Deferred.make<void, VmImageUpdateError>();
    const [running, started] = yield* Ref.modify(
      state,
      (previous): [readonly [Deferred.Deferred<void, VmImageUpdateError>, boolean], State] =>
        previous._tag === "building"
          ? [[previous.done, false], previous]
          : [[done, true], { _tag: "building", done }],
    );
    if (!started) return running;
    yield* PubSub.publish(changes, undefined);
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* fs.makeDirectory(stale.directory, { recursive: true });
        const log = yield* fs.open(path.join(stale.directory, "build.log"), { flag: "w" });
        yield* build({
          directory: stale.directory,
          files,
          inputs: stale.inputs,
          sources: stale.sources,
          tools,
          output: (chunk) => log.writeAll(chunk).pipe(Effect.ignore),
        });
      }),
    ).pipe(
      Effect.provideContext(buildContext),
      Effect.matchCauseEffect({
        onSuccess: () =>
          Ref.set(state, { _tag: "idle" }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
        onFailure: (cause) => {
          const detail = describe(cause);
          return Effect.logWarning("Building the VM image failed", cause).pipe(
            Effect.andThen(Ref.set(state, { _tag: "failed", inputs: stale.key, detail })),
            Effect.andThen(
              Deferred.fail(done, new VmImageUpdateError({ detail, missingTool: false })),
            ),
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
        return { status: "failed", detail: current.detail } satisfies VmImageStatus;
      }
      if ("missing" in stale.tools) {
        return {
          status: stale.missing ? "missing" : "outdated",
          detail: stale.tools.missing,
        } satisfies VmImageStatus;
      }
      if (stale.missing) return { status: "missing" } satisfies VmImageStatus;
      yield* start(stale, stale.tools.tools, stale.files);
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
      if ("missing" in stale.tools) {
        return yield* new VmImageUpdateError({ detail: stale.tools.missing, missingTool: true });
      }
      return Deferred.await(yield* start(stale, stale.tools.tools, stale.files));
    }).pipe(Effect.withSpan("VmImageUpdater.gate")),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    buildsMissing: true,
  });
});

const inert = VmImageUpdater.of({
  status: Effect.undefined,
  gate: Effect.undefined,
  subscribeChanges: Effect.succeed(Stream.empty),
  buildsMissing: false,
});

/**
 * Only a packaged server builds the image and keeps it current. A dev server in the main checkout
 * shares the installed app's T3 home, and building the checkout's image there would undo the app's.
 */
export const layer = Layer.effect(
  VmImageUpdater,
  Effect.gen(function* () {
    if (!GUEST_IMAGE_BUNDLED) return inert;
    return yield* make({ baseDir: (yield* ServerConfig.ServerConfig).baseDir });
  }),
);

/** Holds VM starts for the image; provide it to the VM runtime layer. */
export const layerGate = Layer.effect(
  VmImageGate,
  Effect.gen(function* () {
    const updater = yield* VmImageUpdater;
    return { buildsMissing: updater.buildsMissing, wait: updater.gate };
  }),
);
