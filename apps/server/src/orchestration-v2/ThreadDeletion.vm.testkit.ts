import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { planThreadDeletion } from "./ThreadDeletion.ts";
import { command, deletedAt, makeProjection } from "./ThreadDeletion.test.ts";

it.effect("queues a VM thread's VM and transcript deletion after its agent and terminals", () =>
  Effect.gen(function* () {
    const base = makeProjection();
    const vmPlan = yield* planThreadDeletion({
      command,
      projection: { ...base, thread: { ...base.thread, isolation: "vm" } },
      attachmentIds: [],
      now: deletedAt,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
    });
    assert.deepEqual(
      vmPlan.effects.map((effect) => effect.request.type),
      [
        "scheduled-tasks.cleanup",
        "terminal.cleanup",
        "preview.cleanup",
        "vm.delete",
        "thread-content.purge",
      ],
    );
    const hostPlan = yield* planThreadDeletion({
      command,
      projection: base,
      attachmentIds: [],
      now: deletedAt,
      idAllocator: yield* IdAllocator.IdAllocatorV2,
    });
    assert.notInclude(
      hostPlan.effects.map((effect) => effect.request.type),
      "vm.delete",
    );
  }).pipe(Effect.provide(IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)))),
);
