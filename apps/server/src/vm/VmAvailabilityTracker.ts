/**
 * Whether this server can run VM threads now, with its default image's upkeep, as every client
 * sees it. Config loads, provider refreshes, settings changes and finished image builds check
 * again, and a changed answer reaches every config subscriber without a reconnect.
 */
import type { VmAvailability } from "@t3tools/contracts";
import { GUEST_IMAGE_BUNDLED } from "@t3tools/vm-firecracker/image";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmImageUpdater from "./VmImageUpdater.ts";

export class VmAvailabilityTracker extends Context.Reference<{
  /** Checks now; subscribers hear the answer when it differs from the last one. */
  readonly refresh: Effect.Effect<VmAvailability>;
  readonly subscribe: Effect.Effect<Stream.Stream<VmAvailability>, never, Scope.Scope>;
}>("t3/vm/VmAvailabilityTracker", {
  // Without the tracker, each check asks the runtime, whose own default refuses.
  defaultValue: () => ({
    refresh: Effect.gen(function* () {
      return yield* (yield* VmRuntime).availability;
    }),
    subscribe: Effect.succeed(Stream.empty),
  }),
}) {}

export const layer = Layer.effect(
  VmAvailabilityTracker,
  Effect.gen(function* () {
    const runtime = yield* VmRuntime;
    const settings = yield* ServerSettings.ServerSettingsService;
    const config = yield* ServerConfig.ServerConfig;
    const changes = yield* PubSub.unbounded<VmAvailability>();
    const last = yield* Ref.make<string | undefined>(undefined);
    // Only a packaged server keeps the image current. A dev server in the main checkout shares the
    // installed app's T3 home, and building the checkout's image there would undo the app's.
    const updater = GUEST_IMAGE_BUNDLED
      ? yield* VmImageUpdater.make({
          baseDir: config.baseDir,
          onSettled: Effect.suspend(() => refresh),
        })
      : undefined;
    const refresh: Effect.Effect<VmAvailability> = Effect.gen(function* () {
      const availability = yield* runtime.availability;
      // A host that can never run a VM never builds an image.
      if (
        updater === undefined ||
        availability.reason === "unsupported-platform" ||
        availability.reason === "kvm-unavailable"
      ) {
        return availability;
      }
      const image = yield* settings.getSettings.pipe(
        Effect.flatMap((current) => updater.check(current.vm)),
        Effect.tapCause((cause) => Effect.logWarning("Checking the VM image failed", cause)),
        Effect.orElseSucceed(() => undefined),
      );
      return image === undefined ? availability : { ...availability, image };
    }).pipe(
      Effect.tap((availability) =>
        Ref.getAndSet(last, JSON.stringify(availability)).pipe(
          Effect.flatMap((previous) =>
            previous === JSON.stringify(availability)
              ? Effect.void
              : PubSub.publish(changes, availability),
          ),
        ),
      ),
      Effect.withSpan("VmAvailabilityTracker.refresh"),
    );
    // Settings name the image files, so a change can make VMs available or not.
    yield* (yield* settings.subscribeChanges).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped,
    );
    return {
      refresh,
      subscribe: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    };
  }),
);
