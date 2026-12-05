import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type VmAvailability } from "@t3tools/contracts";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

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
