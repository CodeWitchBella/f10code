import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RuntimePolicy from "./RuntimePolicy.ts";
import {
  firstChecks,
  layerTest,
  layerWithPolicy,
  makeThread,
  modelSelection,
  uncheckedHostOnlyInstanceId,
  uncheckedVmInstanceId,
  vmInstanceId,
} from "./RuntimePolicy.test.ts";

// Suspended: `layerTest` is not yet initialized while RuntimePolicy.test.ts imports this module.
it.layer(Layer.suspend(() => layerTest))("RuntimePolicyV2", (it) => {
  it.effect(
    "runs a VM thread in its guest workspace, and only on a provider that runs in a VM",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const thread = makeThread({ now, worktreePath: null, isolation: "vm" });

        const vm = yield* policy.resolve({
          thread,
          modelSelection: { instanceId: vmInstanceId, model: "test-model" },
        });
        assert.deepEqual(vm, {
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: "/workspace",
          isolation: "vm",
        });

        // Right after the server starts, a command decision lets the placeholder through without
        // probing; the turn start waits for the check, and only a checked "no" refuses.
        const unchecked = { instanceId: uncheckedVmInstanceId, model: "test-model" };
        const hostOnly = { instanceId: uncheckedHostOnlyInstanceId, model: "test-model" };
        assert.equal(
          (yield* policy.resolve({ thread, modelSelection: unchecked })).isolation,
          "vm",
        );
        assert.equal((yield* policy.resolve({ thread, modelSelection: hostOnly })).isolation, "vm");
        assert.deepEqual(firstChecks, []);
        const started = yield* policy.resolve({
          thread,
          modelSelection: unchecked,
          awaitProviderCheck: true,
        });
        assert.equal(started.isolation, "vm");
        const startRefused = yield* policy
          .resolve({ thread, modelSelection: hostOnly, awaitProviderCheck: true })
          .pipe(Effect.flip);
        assert.equal(startRefused._tag, "RuntimePolicyVmUnsupportedError");
        assert.deepEqual(firstChecks, [uncheckedVmInstanceId, uncheckedHostOnlyInstanceId]);

        const refused = yield* policy.resolve({ thread, modelSelection }).pipe(Effect.flip);
        assert.equal(refused._tag, "RuntimePolicyVmUnsupportedError");
        assert.include(refused.message, 'provider instance "codex" cannot run there');
        assert.notProperty(
          yield* policy.resolve({
            thread: makeThread({ now, worktreePath: null }),
            modelSelection,
          }),
          "isolation",
        );
      }),
  );
});

it.effect("refuses a VM thread's mode that the provider can't stand in for with a safer one", () =>
  Effect.gen(function* () {
    const inMode = (runtimeMode: RuntimeMode, supportedRuntimeModes?: ReadonlyArray<RuntimeMode>) =>
      RuntimePolicy.refuseUnsupportedVmMode(runtimeMode, {
        driver: ProviderDriverKind.make("codex"),
        displayName: "Codex",
        ...(supportedRuntimeModes ? { supportedRuntimeModes } : {}),
      });
    const refused = yield* inMode("approval-required", ["full-access"]).pipe(Effect.flip);
    assert.include(refused.message, "Codex runs only with Full access in a VM thread.");
    yield* inMode("full-access", ["full-access"]);
    yield* inMode("auto", ["full-access", "approval-required"]);
    yield* inMode("auto");
  }),
);

it.effect("refuses every host thread's turn", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const now = yield* DateTime.now;
    for (const worktreePath of [null, "/repo/worktree"]) {
      const refused = yield* policy
        .resolve({ thread: makeThread({ now, worktreePath }), modelSelection })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyHostThreadRefusedError");
    }
    const vm = yield* policy.resolve({
      thread: makeThread({ now, worktreePath: null, isolation: "vm" }),
      modelSelection: { instanceId: vmInstanceId, model: "test-model" },
    });
    assert.equal(vm.isolation, "vm");
  }).pipe(Effect.provide(Layer.suspend(() => layerWithPolicy(undefined, { hostThreads: false })))),
);
