// oxlint-disable effecttsgo/node-builtin-import -- the fixtures build real repositories on disk before any Effect runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { it } from "@effect/vitest";
import { EventId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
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

  // A VM thread clones the branch, so a worktree would stay behind on the host unused.
  it.effect("prepares only the pull request's branch, and moves it to a newer head", () =>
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
        branch: git("rev-parse", "refs/heads/fix"),
        worktrees: git("worktree", "list", "--porcelain").pipe(
          Effect.map((list) => list.split("\n").filter((line) => line.startsWith("worktree "))),
          Effect.map((worktrees) => worktrees.length),
        ),
      });

      const created = yield* prepare;
      expect(created).toMatchObject({
        branch: "fix",
        worktreePath: null,
        isOnPullRequestHead: true,
      });
      expect(yield* state).toEqual({ branch: firstHead, worktrees: 1 });
      expect(yield* git("rev-parse", "--abbrev-ref", "fix@{upstream}")).toBe("origin/fix");

      const secondHead = yield* push("second");
      expect((yield* prepare).isOnPullRequestHead).toBe(true);
      expect(yield* state).toEqual({ branch: secondHead, worktrees: 1 });

      // A commit only this repository has stays, and the client hears that the head was not reached.
      yield* git("checkout", "fix");
      const own = yield* commit("own");
      yield* git("checkout", "--detach", secondHead);
      yield* push("third");
      const diverged = yield* prepare;
      expect(diverged).toMatchObject({ worktreePath: null, isOnPullRequestHead: false });
      expect(yield* state).toEqual({ branch: own, worktrees: 1 });

      // Folders that have the branch checked out keep their commit, the project's and any other's.
      yield* git("branch", "--force", "fix", firstHead);
      yield* git("checkout", "fix");
      const held = yield* prepare;
      expect(held).toMatchObject({ branch: "fix", worktreePath: null, isOnPullRequestHead: false });
      expect(held.branchHeldByWorktree).toBeUndefined();
      expect(yield* git("rev-parse", "HEAD")).toBe(firstHead);
      yield* git("checkout", "--detach");
      const other = NodePath.join(NodeFS.realpathSync(yield* makeTempDir("t3code-old-")), "fix");
      yield* git("worktree", "add", other, "fix");
      expect(yield* prepare).toMatchObject({
        worktreePath: null,
        isOnPullRequestHead: false,
        branchHeldByWorktree: other,
      });
      expect(yield* state).toEqual({ branch: firstHead, worktrees: 2 });
    }),
  );

  // The hook that forwards a VM's pushes has only this record to tell it where they may go.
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
        const { manager } = yield* makeManager({
          hostThreads: false,
          providerScenario: {
            pullRequest: {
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
            },
            repositoryCloneUrls: { "octocat/codething-mvp": { url: fork, sshUrl: fork } },
          },
        });
        const { branch } = yield* manager.preparePullRequestThread({
          cwd: repoDir,
          reference: "7",
          mode,
        });
        return yield* git("config", "--get", `branch.${branch}.t3-push-target`);
      });

      expect(yield* prepare("fix", false, "worktree")).toBe("origin refs/heads/fix");
      expect(yield* prepare("fix", false, "local")).toBe("origin refs/heads/fix");
      expect(yield* prepare("main", true, "worktree")).toBe("octocat refs/heads/main");
      expect(yield* prepare("main", false, "worktree")).toBe("default-branch");
    }),
  );

  it.effect("removes the worktree it refreshes a branch in when the request is cancelled", () =>
    Effect.gen(function* () {
      const repoDir = yield* makeTempDir("t3code-git-manager-");
      yield* initRepo(repoDir);
      yield* runGit(repoDir, ["branch", "t3code/pr-7/fix"]);
      const cloneUrlsGate = {
        started: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { manager } = yield* makeManager({
        hostThreads: false,
        providerScenario: {
          cloneUrlsGate,
          pullRequest: {
            number: 7,
            title: "Fix",
            url: "https://github.com/pingdotgg/codething-mvp/pull/7",
            baseRefName: "main",
            headRefName: "fix",
            isCrossRepository: true,
            headRepositoryNameWithOwner: "octocat/codething-mvp",
            headRepositoryOwnerLogin: "octocat",
          },
        },
      });
      const worktrees = runGit(repoDir, ["worktree", "list"]).pipe(
        Effect.map((result) => result.stdout.trim().split("\n").length),
      );
      const preparing = yield* manager
        .preparePullRequestThread({ cwd: repoDir, reference: "7", mode: "worktree" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(cloneUrlsGate.started);
      expect(yield* worktrees).toBe(2);
      const interrupting = yield* Fiber.interrupt(preparing).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(cloneUrlsGate.release, undefined);
      yield* Fiber.join(interrupting);
      expect(yield* worktrees).toBe(1);
    }),
  );
});
