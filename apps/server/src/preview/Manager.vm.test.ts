import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as PreviewManager from "./Manager.ts";

const VM_THREAD = ThreadId.make("vm-thread");
const UNREADABLE_THREAD = ThreadId.make("unreadable-thread");

const layer = PreviewManager.layer.pipe(
  Layer.provide(
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadShell: (threadId) =>
        threadId === UNREADABLE_THREAD
          ? Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }))
          : Effect.succeed(threadId === VM_THREAD ? ({ isolation: "vm" } as never) : null),
    }),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-manager-vm-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

it.layer(layer)("PreviewManager on VM threads", (it) => {
  it.effect("refuses VM threads and threads it can't read", () =>
    Effect.gen(function* () {
      const manager = yield* PreviewManager.PreviewManager;
      for (const threadId of [VM_THREAD, UNREADABLE_THREAD]) {
        const error = yield* Effect.flip(manager.open({ threadId, url: "localhost:5173" }));
        expect(error._tag).toBe("PreviewUnavailableError");
        expect((yield* manager.list({ threadId })).sessions).toHaveLength(0);
      }
    }),
  );
});
