// oxlint-disable effecttsgo/node-builtin-import -- the fixtures build real repositories on disk before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { pullRequestHeadRef } from "@t3tools/vm-firecracker/git-refs";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  createBareRemote,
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

  // A VM gets the head from its remote, so nothing the user has here needs to move.
  it.effect("prepares a pull request for a VM without making or touching a local branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const git = (...args: ReadonlyArray<string>) =>
        runGit(repoDir, args).pipe(Effect.map((result) => result.stdout.trim()));
      const commit = Effect.fnUntraced(function* (text: string) {
        NodeFS.writeFileSync(NodePath.join(repoDir, "pr.txt"), text);
        yield* git("add", "pr.txt");
        yield* git("commit", "-m", text);
        return yield* git("rev-parse", "HEAD");
      });
      yield* git("remote", "add", "origin", yield* createBareRemote());
      yield* git("push", "-u", "origin", "main");
      yield* git("checkout", "--detach");
      const push = (text: string) =>
        commit(text).pipe(
          Effect.tap(() => git("push", "origin", "HEAD:refs/heads/fix", "HEAD:refs/pull/7/head")),
        );
      const firstHead = yield* push("first");
      const { manager } = yield* makeManager({
        hostThreads: false,
        providerScenario: {
          pullRequest: {
            number: 7,
            title: "Fix",
            url: "https://github.com/pingdotgg/codething-mvp/pull/7",
            baseRefName: "main",
            headRefName: "fix",
            state: "open",
          },
        },
      });
      const prepare = manager.preparePullRequestThread({
        cwd: repoDir,
        reference: "7",
        mode: "worktree",
      });
      const state = Effect.all({
        branches: git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads"),
        worktrees: git("worktree", "list", "--porcelain").pipe(
          Effect.map((list) => list.split("\n").filter((line) => line.startsWith("worktree "))),
          Effect.map((worktrees) => worktrees.length),
        ),
      });

      const before = yield* state;
      const created = yield* prepare;
      expect(created).toMatchObject({
        branch: "fix",
        worktreePath: null,
        isOnPullRequestHead: true,
      });
      expect(yield* state).toEqual(before);
      expect(yield* git("rev-parse", pullRequestHeadRef("fix"))).toBe(firstHead);

      yield* git("checkout", "-b", "fix", firstHead);
      yield* commit("own");
      const withOwn = yield* state;
      yield* git("checkout", "--detach", firstHead);
      const secondHead = yield* push("second");
      for (const checkout of [["--detach"], ["fix"]]) {
        yield* git("checkout", ...checkout);
        expect(yield* prepare).toMatchObject({
          branch: "fix",
          worktreePath: null,
          isOnPullRequestHead: true,
        });
        expect(yield* state).toEqual(withOwn);
      }

      // Deleted from its remote, the head is still what a VM starts from.
      yield* git("push", "origin", ":refs/heads/fix");
      expect((yield* prepare).isOnPullRequestHead).toBe(true);
      expect(yield* git("rev-parse", pullRequestHeadRef("fix"))).toBe(secondHead);
      expect(yield* state).toEqual(withOwn);
    }),
  );

  // The route that forwards a VM's pushes has only this record to tell it where they may go.
  it.effect("records where a prepared branch's pushes go, and never the default branch", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      const git = (...args: ReadonlyArray<string>) =>
        runGit(repoDir, args).pipe(Effect.map((result) => result.stdout.trim()));
      const fork = yield* createBareRemote();
      yield* git("remote", "add", "origin", yield* createBareRemote());
      yield* git("push", "-u", "origin", "main", "main:refs/heads/fix");
      yield* git("push", "origin", "main:refs/pull/7/head");
      yield* git("push", fork, "main");
      yield* git("checkout", "--detach");
      const prepare = Effect.fnUntraced(function* (
        headRefName: string,
        isCrossRepository: boolean,
        mode: "worktree" | "local",
      ) {
        const pullRequest = {
          number: 7,
          title: "Fix",
          url: "https://github.com/pingdotgg/codething-mvp/pull/7",
          baseRefName: "main",
          headRefName,
          isCrossRepository,
          ...(isCrossRepository
            ? {
                headRepositoryNameWithOwner: "octocat/codething-mvp",
                headRepositoryOwnerLogin: "octocat",
              }
            : {}),
        };
        const { manager } = yield* makeManager({
          hostThreads: false,
          providerScenario: {
            pullRequest,
            prListByHeadSelector: { main: [pullRequest] },
            repositoryCloneUrls: { "octocat/codething-mvp": { url: fork, sshUrl: fork } },
          },
        });
        const { branch } = yield* manager.preparePullRequestThread({
          cwd: repoDir,
          reference: "7",
          mode,
        });
        if (isCrossRepository) {
          // Only the record says that the branch is another one on the fork.
          expect(yield* git("for-each-ref", `refs/heads/${branch}`)).toBe("");
          for (const [remote, owner] of [
            ["origin", "pingdotgg"],
            ["octocat", "octocat"],
          ]) {
            const url = `https://github.com/${owner}/codething-mvp.git`;
            yield* git("config", `remote.${remote}.url`, url);
          }
          expect((yield* manager.branchPullRequest({ cwd: repoDir, branch }))?.number).toBe(7);
        }
        return yield* git("config", "--get", `branch.${branch}.t3-push-target`);
      });

      expect(yield* prepare("fix", false, "worktree")).toBe("origin refs/heads/fix");
      expect(yield* prepare("fix", false, "local")).toBe("origin refs/heads/fix");
      expect(yield* prepare("main", false, "worktree")).toBe("default-branch");
      expect(yield* prepare("main", true, "worktree")).toBe("octocat refs/heads/main");
    }),
  );
});
