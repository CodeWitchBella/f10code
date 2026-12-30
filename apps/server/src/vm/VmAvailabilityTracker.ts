/**
 * Whether this server can run VM threads now, with its image's upkeep and isolation level, as
 * every client sees it.
 * Config loads, provider refreshes, settings changes and image builds starting or ending check
 * again, and a changed answer reaches every config subscriber without a reconnect.
 */
import type { VmAvailability } from "@t3tools/contracts/vm";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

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
    const changes = yield* PubSub.unbounded<VmAvailability>();
    const last = yield* Ref.make<string | undefined>(undefined);
    const updater = yield* VmImageUpdater.VmImageUpdater;
    const undecided = settings.getSettings.pipe(
      Effect.map(({ vm }) => vm.vmRequireIsolation === undefined),
    );
    const deciding = yield* Semaphore.make(1);
    const requireIsolation = Effect.gen(function* () {
      if (!(yield* undecided)) return;
      yield* settings.updateSettings({ vm: { vmRequireIsolation: true } });
      yield* Effect.logInfo("VMs run only isolated from now on: this host can run them so");
    }).pipe(
      deciding.withPermits(1),
      Effect.catch((cause) => Effect.logWarning("Could not require isolation for VMs", { cause })),
    );
    const refresh: Effect.Effect<VmAvailability> = Effect.gen(function* () {
      const availability = yield* runtime.availability;
      // A host that can never run a VM never builds an image.
      if (
        availability.reason === "unsupported-platform" ||
        availability.reason === "kvm-unavailable"
      ) {
        return availability;
      }
      // The first isolated level seen turns the requirement on; only the user turns it off again.
      if (availability.isolation?.level === "isolated") yield* requireIsolation;
      const image = yield* updater.status;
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
    // A headless server used only from its CLI starts VMs with no config load ever checking.
    yield* Effect.gen(function* () {
      if (!(yield* undecided)) return true;
      const { isolation } = yield* runtime.availability;
      if (isolation?.level !== "isolated") return isolation?.reason !== "launcher-missing";
      yield* requireIsolation;
      return !(yield* undecided);
    }).pipe(
      // No answer from the launcher may pass: a user manager still busy starting the session.
      Effect.repeat({
        until: (settled) => settled,
        schedule: Schedule.exponential("10 seconds"),
        times: 4,
      }),
      Effect.catch((cause) => Effect.logWarning("Could not check VM isolation", { cause })),
      Effect.forkScoped,
    );
    // Settings say a change is checked again: saving any is how a user asks for a fresh check.
    yield* Stream.merge(yield* settings.subscribeChanges, yield* updater.subscribeChanges).pipe(
      Stream.runForEach(() => refresh),
      Effect.forkScoped,
    );
    return {
      refresh,
      subscribe: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
    };
  }),
);
