import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { VmAvailability } from "@t3tools/contracts/vm";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmAvailabilityTracker from "./VmAvailabilityTracker.ts";
import * as VmImageUpdater from "./VmImageUpdater.ts";

// Story 7: a client that stays connected while the image is built learns it can start VM threads.
it.effect(
  "tells connected clients when another config load or a settings change finds a change",
  () =>
    Effect.gen(function* () {
      const settingsChanges = yield* PubSub.unbounded<typeof DEFAULT_SERVER_SETTINGS>();
      const layer = VmAvailabilityTracker.layer.pipe(
        Layer.provideMerge(
          VmRuntimeFake.layer({ availability: { available: false, reason: "rootfs-missing" } }),
        ),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
            subscribeChanges: PubSub.subscribe(settingsChanges).pipe(
              Effect.map(Stream.fromSubscription),
            ),
          }),
        ),
        Layer.provide(VmImageUpdater.layer),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "vm-availability-test-" })),
        Layer.provide(
          Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto),
        ),
      );
      yield* Effect.gen(function* () {
        const tracker = yield* VmAvailabilityTracker.VmAvailabilityTracker;
        const fake = yield* VmRuntimeFake.FakeVmRuntime;
        const received = yield* Queue.unbounded<VmAvailability>();
        yield* (yield* tracker.subscribe).pipe(
          Stream.runForEach((availability) => Queue.offer(received, availability)),
          Effect.forkScoped({ startImmediately: true }),
        );

        assert.deepEqual(yield* tracker.refresh, { available: false, reason: "rootfs-missing" });
        assert.deepEqual(yield* Queue.take(received), {
          available: false,
          reason: "rootfs-missing",
        });
        // Unchanged answers reach no one.
        yield* tracker.refresh;
        yield* fake.setAvailability({ available: true });
        yield* tracker.refresh;
        assert.deepEqual(yield* Queue.take(received), { available: true });

        yield* fake.setAvailability({ available: false, reason: "kvm-unavailable" });
        yield* PubSub.publish(settingsChanges, DEFAULT_SERVER_SETTINGS);
        assert.deepEqual(yield* Queue.take(received), {
          available: false,
          reason: "kvm-unavailable",
        });
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
);

it.effect("requires isolation from its own start, and never overrides a choice", () =>
  Effect.gen(function* () {
    const settings = yield* Ref.make<typeof DEFAULT_SERVER_SETTINGS>(DEFAULT_SERVER_SETTINGS);
    const required = yield* Deferred.make<void>();
    const updates = yield* Ref.make(0);
    const layer = VmAvailabilityTracker.layer.pipe(
      Layer.provideMerge(
        VmRuntimeFake.layer({
          availability: { available: false, isolation: { reason: "launcher-missing" } },
        }),
      ),
      Layer.provide(
        Layer.mock(ServerSettings.ServerSettingsService)({
          subscribeChanges: Effect.succeed(Stream.empty),
          getSettings: Ref.get(settings),
          updateSettings: (patch) =>
            Ref.update(updates, (count) => count + 1).pipe(
              Effect.andThen(
                Ref.updateAndGet(settings, (current) => ({
                  ...current,
                  vm: { ...current.vm, ...patch.vm },
                })),
              ),
              Effect.tap(() => Deferred.succeed(required, undefined)),
            ),
        }),
      ),
      Layer.provide(VmImageUpdater.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "vm-availability-test-" })),
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto),
      ),
    );
    yield* Effect.gen(function* () {
      const tracker = yield* VmAvailabilityTracker.VmAvailabilityTracker;
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      // No client loads a config, and the launcher's first answer was lost.
      yield* TestClock.adjust("1 second");
      yield* fake.setAvailability({ available: true, isolation: { level: "isolated" } });
      yield* TestClock.adjust("10 seconds");
      yield* Deferred.await(required);
      assert.isTrue((yield* Ref.get(settings)).vm.vmRequireIsolation);
      yield* tracker.refresh;
      assert.equal(yield* Ref.get(updates), 1);

      yield* Ref.update(settings, (current) => ({
        ...current,
        vm: { ...current.vm, vmRequireIsolation: false },
      }));
      yield* tracker.refresh;
      assert.isFalse((yield* Ref.get(settings)).vm.vmRequireIsolation);
      assert.equal(yield* Ref.get(updates), 1);
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);

it.effect("reports the image's upkeep while a sandboxed server's broker is missing", () =>
  Effect.gen(function* () {
    const sandboxed: VmAvailability = {
      available: false,
      reason: "flatpak-sandbox",
      broker: { problem: "missing", installBranch: "stable" },
    };
    const layer = VmAvailabilityTracker.layer.pipe(
      Layer.provideMerge(VmRuntimeFake.layer({ availability: sandboxed })),
      Layer.provide(
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          subscribeChanges: Effect.succeed(Stream.empty),
        }),
      ),
      Layer.provide(
        Layer.mock(VmImageUpdater.VmImageUpdater)({
          status: Effect.succeed({ status: "missing" }),
          subscribeChanges: Effect.succeed(Stream.empty),
          buildsMissing: true,
        }),
      ),
      Layer.provide(NodeServices.layer),
    );
    yield* Effect.gen(function* () {
      const tracker = yield* VmAvailabilityTracker.VmAvailabilityTracker;
      assert.deepEqual(yield* tracker.refresh, { ...sandboxed, image: { status: "missing" } });
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.scoped),
);
