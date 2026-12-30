import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { HOST_THREADS_REFUSED, HostThreads } from "../hostThreads.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { archiveHostThreads } from "./HostThreadArchive.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const instanceId = ProviderInstanceId.make("codex");
const layerDatabase = SqlitePersistence.layerMemory;
// Upstream's orchestrator, which made these threads on the host.
const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "host-thread-archive" },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("nothing here starts an agent"),
      } as ProviderAdapter.ProviderAdapter["Service"],
    ]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
  layerDatabase,
  NodeCrypto.layer,
);

it.effect("archives host threads once, over an interrupted start, and leaves the rest alone", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const create = (name: string, isolation?: "vm") =>
      orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:create:${name}`),
        threadId: ThreadId.make(name),
        projectId: ProjectId.make("project:archive"),
        title: name,
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: isolation === undefined ? "/repo/worktree" : null,
        ...(isolation === undefined ? {} : { isolation }),
        createdBy: "user",
        creationSource: "web",
      });
    yield* create("host-1");
    yield* create("host-2");
    yield* create("vm", "vm");
    const archived = Effect.forEach(["host-1", "host-2", "vm"], (name) =>
      orchestrator
        .getThreadShell(ThreadId.make(name))
        .pipe(Effect.map((thread) => thread?.archivedAt != null)),
    );
    const start = (runs: Orchestrator.OrchestratorV2["Service"]) =>
      archiveHostThreads().pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, runs),
        Effect.provideService(HostThreads, false),
      );

    // The first start dies after one thread.
    let dispatches = 0;
    yield* start({
      ...orchestrator,
      dispatch: (command) =>
        dispatches++ === 0 ? orchestrator.dispatch(command) : Effect.interrupt,
    }).pipe(Effect.exit);
    assert.equal((yield* archived).filter(Boolean).length, 1);

    assert.deepEqual(yield* start(orchestrator), { archived: 1, left: 0 });
    assert.deepEqual(yield* archived, [true, true, false]);

    // A thread the user takes back out of the archive stays out.
    yield* orchestrator.dispatch({
      type: "thread.unarchive",
      commandId: CommandId.make("command:unarchive"),
      threadId: ThreadId.make("host-1"),
    });
    assert.deepEqual(yield* start(orchestrator), { archived: 0, left: 0 });
    assert.deepEqual(yield* archived, [false, true, false]);
    assert.equal(
      (yield* orchestrator.getThreadShell(ThreadId.make("host-2")))?.worktreePath,
      "/repo/worktree",
    );

    // Taken out, it says why it can't go on, though its provider is gone too.
    const vmOnly = yield* Layer.build(
      Layer.fresh(
        ProviderReplayHarness.layerWithRegistry(
          { name: "host-thread-refusal" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          {
            databaseLayer: Layer.succeed(SqlClient.SqlClient, yield* SqlClient.SqlClient),
            runEffectWorker: false,
            hostThreads: false,
          },
        ),
      ),
    );
    const { dispatch } = Context.get(vmOnly, Orchestrator.OrchestratorV2);
    const threadId = ThreadId.make("host-1");
    const refused = yield* Effect.forEach(
      [
        dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:message"),
          threadId,
          messageId: MessageId.make("message"),
          text: "Go on",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        }),
        dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make("command:model"),
          threadId,
          modelSelection: { instanceId, model: "gpt-6" },
        }),
        dispatch({
          type: "checkpoint.rollback",
          commandId: CommandId.make("command:rollback"),
          threadId,
          checkpointId: CheckpointId.make("checkpoint"),
          scopeId: CheckpointScopeId.make("scope"),
        }),
      ],
      Effect.flip,
    );
    assert.deepEqual(
      refused.map((error) => "cause" in error && error.cause),
      [HOST_THREADS_REFUSED, HOST_THREADS_REFUSED, HOST_THREADS_REFUSED],
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
