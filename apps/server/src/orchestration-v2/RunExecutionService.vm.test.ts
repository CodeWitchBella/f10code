import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

// A VM's agent writes the reply, so it chooses the path the host would open.
it.live.each([
  { isolation: "vm", sized: false },
  { isolation: undefined, sized: true },
] as const)(
  "measures an image a reply names only for a host thread (isolation: $isolation)",
  ({ isolation, sized }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const image = `${yield* fileSystem.makeTempDirectoryScoped()}/host.png`;
      yield* fileSystem.writeFile(image, PNG);
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const threadId = ThreadId.make("thread:reply-image");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("reply-image:create"),
          threadId,
          projectId: ProjectId.make("project:reply-image"),
          title: "Reply image",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          ...(isolation === undefined ? {} : { isolation }),
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("reply-image:send"),
          threadId,
          messageId: MessageId.make("message:reply-image"),
          text: "Show me the image",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const reply = yield* orchestrator.streamStoredEvents.pipe(
          Stream.map(({ event }) =>
            event.type === "turn-item.updated" && event.payload.type === "assistant_message"
              ? event.payload
              : undefined,
          ),
          Stream.filter((item) => item !== undefined),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );
        assert.include(reply.text, image);
        assert.deepEqual(
          Object.values(reply.mediaSizes ?? {}),
          sized ? [{ width: 1, height: 1 }] : [],
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name: "run-execution-vm" },
            ProviderAdapterRegistry.layerFromAdapters([
              makeCapturingCodexAdapter(capturedTurns, {
                response: `![Shot](${image})`,
                modelSelection,
              }),
            ]),
            {
              providerInstances: {
                getInstance: () =>
                  Effect.succeed({
                    snapshot: {
                      getSnapshot: Effect.succeed({ supportsVmIsolation: true } as ServerProvider),
                    },
                  } as ProviderInstance),
              },
            },
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
