import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BrowserProfileId } from "@t3tools/contracts/browserProfile";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { expect } from "vite-plus/test";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PreviewManager from "./Manager.ts";

const VM_THREAD = ThreadId.make("vm-thread");
const DRAFT = ThreadId.make("draft");
const EMPTY_THREAD = ThreadId.make("empty-thread");
const UNREADABLE_THREAD = ThreadId.make("unreadable-thread");

const layer = PreviewManager.layer.pipe(
  Layer.provideMerge(
    ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    ),
  ),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-preview-manager-vm-" })),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(NodeServices.layer),
);

it.layer(layer)("PreviewManager on VM threads", (it) => {
  it.effect(
    "opens VM threads only in the server's browser, none it can't read or that has no VM yet",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        for (const thread of [
          makeThread(VM_THREAD, now, { isolation: "vm" }),
          makeThread(EMPTY_THREAD, now),
          makeThread(UNREADABLE_THREAD, now),
        ]) {
          yield* projections.apply(threadCreatedEvent(`event:${thread.id}`, thread, now));
        }
        yield* sql`UPDATE orchestration_v2_projection_threads
        SET payload_json = json_remove(payload_json, '$.modelSelection')
        WHERE thread_id = ${UNREADABLE_THREAD}`;
        const manager = yield* PreviewManager.PreviewManager;
        for (const input of [
          { threadId: VM_THREAD },
          { threadId: VM_THREAD, runtime: "desktop" },
          { threadId: VM_THREAD, runtime: "server", automationOwner: "agent" },
          { threadId: UNREADABLE_THREAD, runtime: "server" },
          { threadId: DRAFT, runtime: "server" },
          { threadId: DRAFT },
          { threadId: EMPTY_THREAD, runtime: "server" },
        ] as const) {
          const error = yield* Effect.flip(manager.open({ ...input, url: "localhost:5173" }));
          expect(error._tag).toBe("PreviewUnavailableError");
          expect((yield* manager.list(input)).sessions).toHaveLength(0);
        }
        const opened = yield* manager.open({
          threadId: VM_THREAD,
          runtime: "server",
          url: "localhost:5173",
          profileId: BrowserProfileId.make("default"),
        });
        // Headless from the start, so a desktop never draws it itself.
        expect(opened).toMatchObject({ vm: true, headless: true });
        expect(opened.profileId).toBeUndefined();
      }),
  );
});
