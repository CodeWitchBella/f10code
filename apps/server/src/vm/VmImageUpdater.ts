/**
 * Keeps the default VM image current. Once an update changes what it is made from (the guest
 * files or the Claude CLI the Agent SDK pins), its stale files are rebuilt in the background, and
 * VMs keep the current ones until each new file lands. It never builds an image from nothing:
 * setting up VM threads is the user's call, so the first build stays `vp run vm:image`.
 */
import type { VmImageStatus, VmSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  buildGuestImage,
  findGuestImageBuildTools,
  GUEST_IMAGE_FILES,
  guestImageInputs,
  guestImageSources,
  managedImagesDirectory,
  staleGuestImageFiles,
} from "@t3tools/vm-firecracker/image";
import * as Cause from "effect/Cause";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import { GUEST_CLAUDE } from "./guestClaude.ts";

type BuildServices =
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest;

type State =
  | { readonly _tag: "idle" }
  | { readonly _tag: "building" }
  // Not retried for the same inputs until the server restarts.
  | { readonly _tag: "failed"; readonly inputs: string; readonly detail: string };

const IDLE: State = { _tag: "idle" };

const describe = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
};

export const make = Effect.fn("VmImageUpdater.make")(function* (options: {
  readonly baseDir: string;
  /** Runs when a build ends, so availability is checked again. */
  readonly onSettled: Effect.Effect<void>;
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
  const state = yield* Ref.make<State>(IDLE);

  /** The image's status for `settings`, starting a build when a file is stale. */
  const check = Effect.fn("VmImageUpdater.check")(function* (settings: VmSettings) {
    const directory = managedImagesDirectory(settings, options.baseDir, path);
    if (directory === undefined) return undefined;
    if (!(yield* fs.exists(path.join(directory, "rootfs.ext4")))) return undefined;
    const sources = yield* guestImageSources;
    const inputs = yield* guestImageInputs({ sources, claude: GUEST_CLAUDE });
    const files = yield* staleGuestImageFiles(directory, inputs);
    if (files.length === 0) return undefined;

    const key = GUEST_IMAGE_FILES.map((name) => inputs[name]).join("");
    const current = yield* Ref.get(state);
    if (current._tag === "building") return { status: "updating" } satisfies VmImageStatus;
    if (current._tag === "failed" && current.inputs === key) {
      return { status: "failed", detail: current.detail } satisfies VmImageStatus;
    }
    const found = files.includes("rootfs.ext4")
      ? yield* findGuestImageBuildTools(environment.PATH)
      : undefined;
    if (found !== undefined && "missing" in found) {
      return { status: "outdated", detail: found.missing } satisfies VmImageStatus;
    }

    const start = yield* Ref.modify(state, (previous): [boolean, State] =>
      previous._tag === "building" ? [false, previous] : [true, { _tag: "building" }],
    );
    if (start) {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const log = yield* fs.open(path.join(directory, "build.log"), { flag: "w" });
          yield* build({
            directory,
            files,
            inputs,
            sources,
            claude: GUEST_CLAUDE,
            tools: found?.tools,
            output: (chunk) => log.writeAll(chunk).pipe(Effect.ignore),
          });
        }),
      ).pipe(
        Effect.matchCauseEffect({
          onSuccess: () => Ref.set(state, IDLE),
          onFailure: (cause) =>
            Effect.logWarning("Updating the VM image failed", cause).pipe(
              Effect.andThen(
                Ref.set(state, { _tag: "failed", inputs: key, detail: describe(cause) }),
              ),
            ),
        }),
        Effect.andThen(options.onSettled),
        Effect.forkIn(scope),
      );
    }
    return { status: "updating" } satisfies VmImageStatus;
  }, Effect.provideContext(buildContext));

  return { check };
});
