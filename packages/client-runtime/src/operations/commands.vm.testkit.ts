/* oxlint-disable t3code/no-untranslated-copy -- Test copy; the rule skips *.test files but not test cases kept in a testkit. */
import {
  CommandId,
  MessageId,
  ProjectId,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { v2Projection, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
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
});
