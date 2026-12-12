// oxlint-disable effecttsgo/node-builtin-import -- the fixtures build real repositories on disk before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  initRepo,
  layerGitManagerTest,
  makeManager,
  makeTempDir,
  runGit,
} from "./GitManager.test.ts";

// The layer is read lazily: this module is evaluated before GitManager.test.ts declares it.
it.layer(Layer.suspend(() => layerGitManagerTest))("GitManager", (it) => {
  // Its null worktree means the project root here; the agent pushes from the VM instead.
  it.effect(
    "refuses host Git actions and pull request checkouts for a VM thread before touching the repository",
    () =>
      Effect.gen(function* () {
        const repoDir = yield* makeTempDir("t3code-git-manager-");
        yield* initRepo(repoDir);
        NodeFS.writeFileSync(NodePath.join(repoDir, "README.md"), "from the host\n");
        const threadId = ThreadId.make("thread:git-vm");
        const providerInstanceId = ProviderInstanceId.make("codex");
        const createdAt = DateTime.makeUnsafe("2026-12-04T00:00:00.000Z");
        const { manager } = yield* makeManager({
          seed: ProjectionStore.ProjectionStoreV2.use((store) =>
            store.apply({
              id: EventId.make("event:git-vm:thread"),
              type: "thread.created",
              threadId,
              providerInstanceId,
              occurredAt: createdAt,
              payload: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project:git-vm"),
                title: "VM thread",
                providerInstanceId,
                modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: "t3/vm",
                worktreePath: null,
                isolation: "vm",
                activeProviderThreadId: null,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
            }),
          ),
        });

        const refused = yield* manager
          .runStackedAction({
            cwd: repoDir,
            action: "commit",
            actionId: "vm-action",
            threadId,
            commitMessage: "From the host",
          })
          .pipe(Effect.flip);

        expect(refused.message).toContain("not available in VM threads");
        // Checking out a pull request for it would run the repository's setup script on the host.
        const checkout = yield* manager
          .preparePullRequestThread({ cwd: repoDir, reference: "1", mode: "local", threadId })
          .pipe(Effect.flip);
        expect(checkout.message).toContain("not available in VM threads");
        expect(
          yield* runGit(repoDir, ["status", "--porcelain"]).pipe(
            Effect.map((result) => result.stdout.trim()),
          ),
        ).toBe("M README.md");
      }),
  );
});
