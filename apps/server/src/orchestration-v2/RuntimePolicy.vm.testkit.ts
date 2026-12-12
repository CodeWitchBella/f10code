import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { SandboxMode } from "../sandboxMode.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import {
  firstChecks,
  layerTest,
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

  it.effect("refuses a host thread's turn while VM threads only is on", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const settings = yield* ServerSettings.ServerSettingsService;
      const now = yield* DateTime.now;
      yield* settings.updateSettings({ vm: { vmThreadsOnly: true } });
      yield* Effect.gen(function* () {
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
      }).pipe(
        Effect.ensuring(
          settings.updateSettings({ vm: { vmThreadsOnly: false } }).pipe(Effect.ignore),
        ),
      );
    }),
  );
});

it.effect("in sandbox mode, refuses every host thread's turn, with VM threads only off", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const now = yield* DateTime.now;
    for (const worktreePath of [null, "/repo/worktree"]) {
      const refused = yield* policy
        .resolve({ thread: makeThread({ now, worktreePath }), modelSelection })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyHostThreadRefusedError");
      assert.notInclude(refused.message, "Settings");
    }
    const vm = yield* policy.resolve({
      thread: makeThread({ now, worktreePath: null, isolation: "vm" }),
      modelSelection: { instanceId: vmInstanceId, model: "test-model" },
    });
    assert.equal(vm.isolation, "vm");
  }).pipe(
    Effect.provide(
      Layer.suspend(() => layerTest).pipe(Layer.provide(Layer.succeed(SandboxMode, true))),
    ),
  ),
);
