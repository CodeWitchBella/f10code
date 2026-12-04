/**
 * Whether this server can run VM threads now, as every connected client sees it. Each config load,
 * provider refresh and settings change checks again, and a changed answer reaches every config
 * subscriber, so a client that stayed connected while the image was built offers VMs without
 * reconnecting.
 */
import type { VmAvailability } from "@t3tools/contracts";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import type * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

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
    const changes = yield* PubSub.unbounded<VmAvailability>();
    const last = yield* Ref.make<string | undefined>(undefined);
    const refresh = runtime.availability.pipe(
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
