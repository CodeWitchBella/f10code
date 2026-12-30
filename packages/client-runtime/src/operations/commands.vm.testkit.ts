/* oxlint-disable t3code/no-untranslated-copy -- Test copy; the rule skips *.test files but not test cases kept in a testkit. */
import { CommandId, MessageId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadLaunchInput } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import { shouldRetryThreadOutboxDelivery } from "../state/threadOutbox.ts";
import { makeSupervisor } from "./commands.test.ts";
import { startThreadTurn } from "./commands.ts";

const layerTestRandom = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

describe("V2 environment commands", () => {
  it.effect("launches a VM thread as a worktree request marked for VM isolation", () =>
    Effect.gen(function* () {
      const launches: OrchestrationV2ThreadLaunchInput[] = [];
      const supervisor = yield* makeSupervisor({ commands: [], projects: [], launches });

      yield* startThreadTurn({
        commandId: CommandId.make("launch-vm"),
        threadId: v2ThreadId,
        message: {
          messageId: MessageId.make("message-vm"),
          role: "user",
          text: "Work in a VM",
          attachments: [],
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        bootstrap: {
          createThread: {
            projectId: ProjectId.make("project-1"),
            title: "Thread",
            modelSelection: v2Projection.thread.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdAt: "2026-06-20T00:00:00.000Z",
          },
          prepareWorktree: {
            projectCwd: "/workspace/project",
            baseBranch: "main",
            startFromOrigin: true,
            isolation: "vm",
          },
        },
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));

      expect(launches[0]?.workspaceStrategy).toEqual({
        type: "worktree",
        baseRef: "main",
        startFromOrigin: true,
        isolation: "vm",
      });
    }).pipe(Effect.provide(layerTestRandom)),
  );

  it.effect(
    "never starts a thread without the folder's changes on a server that ignores them",
    () =>
      Effect.gen(function* () {
        const launches: OrchestrationV2ThreadLaunchInput[] = [];
        const localChanges = { head: "a".repeat(40), branch: "main", fingerprint: "shown" };
        const start = Effect.fnUntraced(function* (advertiseVmLocalChanges: boolean) {
          const supervisor = yield* makeSupervisor({
            commands: [],
            projects: [],
            launches,
            advertiseVmLocalChanges,
          });
          return yield* startThreadTurn({
            commandId: CommandId.make("launch-changes"),
            threadId: v2ThreadId,
            message: {
              messageId: MessageId.make("message-changes"),
              role: "user",
              text: "Go on with this",
              attachments: [],
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            bootstrap: { vmBranch: "main", localChanges },
          }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
        });

        const refused = yield* start(false).pipe(Effect.flip);
        expect(refused).toMatchObject({ _tag: "VmLocalChangesUnsupportedError" });
        expect(shouldRetryThreadOutboxDelivery(refused)).toBe(false);
        expect(launches).toEqual([]);
        yield* start(true);
        expect(launches[0]?.localChanges).toEqual(localChanges);
      }).pipe(Effect.provide(layerTestRandom)),
  );
});
