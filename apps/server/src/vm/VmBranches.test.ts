import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { pullRequestHeadRef, vmLocalOnlyRef, vmStartRef } from "@t3tools/vm-firecracker/git-refs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VmBranches from "./VmBranches.ts";

const threadId = ThreadId.make("thread:vm/branches");

const layerNode = Layer.merge(NodeServices.layer, NodeCrypto.layer);
const layer = VmBranches.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provide(VcsProcess.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-branches-" })),
);

it.live("starts a VM's branch from origin without making one in the user's repository", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-branches-" });
    const project = path.join(root, "project");
    const origin = path.join(root, "origin.git");
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const branches = yield* VmBranches.VmBranches;
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      driver
        .execute({
          operation: "test",
          cwd,
          args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    yield* git(root, "init", "-q", "-b", "main", project);
    yield* git(root, "init", "-q", "--bare", "-b", "main", origin);
    yield* git(project, "commit", "-q", "--allow-empty", "-m", "init");
    const pushed = yield* git(project, "rev-parse", "HEAD");
    yield* git(project, "remote", "add", "origin", origin);
    yield* git(project, "push", "-q", "origin", "main", "main:late");
    yield* git(project, "update-ref", "-d", "refs/remotes/origin/late");
    yield* git(project, "branch", "fix");
    yield* git(project, "commit", "-q", "--allow-empty", "-m", "unpushed");
    const heads = git(project, "for-each-ref", "refs/heads");
    const before = yield* heads;

    const start = (input: { branch: string; startPoint: string; anyName?: boolean }) =>
      branches.start({ threadId, cwd: project, anyName: false, ...input });
    assert.include(
      (yield* start({ branch: "new", startPoint: "main" }).pipe(Effect.flip)).message,
      '"main" isn\'t there yet. Push it first',
    );
    assert.deepEqual(yield* start({ branch: "t3code/tmp", startPoint: "origin/main" }), {
      branch: "t3code/tmp",
    });
    assert.equal(yield* git(project, "rev-parse", vmStartRef(threadId, "t3code/tmp")), pushed);
    // A name that a branch or another thread has is no free one, though neither is on origin.
    const taken = yield* start({ branch: "fix", startPoint: "origin/main" }).pipe(Effect.flip);
    assert.include(taken.message, 'There is already a branch "fix"');
    yield* branches.start({
      threadId: ThreadId.make("other"),
      cwd: project,
      branch: "fix-1",
      startPoint: "origin/main",
      anyName: true,
    });
    const renamed = yield* branches.rename({
      threadId,
      cwd: project,
      oldBranch: "t3code/tmp",
      newBranch: "fix",
    });
    assert.deepEqual(renamed, { branch: "fix-2" });
    assert.equal(yield* git(project, "rev-parse", vmStartRef(threadId, "fix-2")), pushed);

    // Nor is one that nobody fetched from the remote, or from where pushes go.
    const fork = path.join(root, "fork.git");
    yield* git(root, "init", "-q", "--bare", "-b", "main", fork);
    yield* git(project, "push", "-q", fork, "origin/main:refs/heads/stale");
    yield* git(project, "config", "remote.origin.pushurl", fork);
    const anyName = { startPoint: "origin/main", anyName: true };
    assert.deepEqual(yield* start({ branch: "late", ...anyName }), { branch: "late-1" });
    assert.deepEqual(yield* start({ branch: "stale", ...anyName }), { branch: "stale-1" });
    yield* git(project, "remote", "add", "fork", fork);
    yield* git(project, "config", "--unset", "remote.origin.pushurl");
    yield* git(project, "config", "branch.stale.pushRemote", "fork");
    assert.deepEqual(yield* start({ branch: "stale", ...anyName }), { branch: "stale-1" });
    // Offline, what was fetched has to do.
    yield* git(project, "remote", "set-url", "origin", path.join(root, "offline.git"));
    assert.deepEqual(yield* start({ branch: "main/x", ...anyName }), { branch: "main-x" });
    yield* git(project, "remote", "set-url", "origin", origin);

    // A branch pushed by someone else since the last fetch counts; one only here doesn't.
    const find = (branch: string) => branches.find({ cwd: project, branch });
    assert.deepEqual(yield* find("late"), { remote: "remote", served: true });
    assert.deepEqual(yield* find("fix"), { remote: "remote", served: false });

    yield* git(project, "update-ref", vmLocalOnlyRef(threadId, "fix-2"), "HEAD");
    for (const branch of ["fix-2", "pr"]) {
      yield* git(project, "update-ref", pullRequestHeadRef(branch), "HEAD");
    }
    yield* branches.forget({ threadId, cwd: project, unusedBranch: "fix-2" });
    assert.equal(
      yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/pull-request"),
      pullRequestHeadRef("pr"),
    );
    assert.equal(
      yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/vm"),
      vmStartRef(ThreadId.make("other"), "fix-1"),
    );
    assert.equal(yield* heads, before);

    // Without an origin, the repository's own branches are what a VM gets.
    yield* git(project, "remote", "rename", "origin", "github");
    const several = yield* start({ branch: "new", startPoint: "main" }).pipe(Effect.flip);
    assert.include(several.message, "Name one of them origin");
    yield* git(project, "remote", "remove", "github");
    yield* git(project, "remote", "remove", "fork");
    assert.deepEqual(yield* find("fix"), { remote: "none", served: true });
    yield* start({ branch: "new", startPoint: "main" });
    assert.equal(yield* heads, before);
    // A setting for a remote, which a user can have for all repositories, makes none.
    yield* git(project, "config", "remote.origin.prune", "true");
    assert.isNull(yield* driver.resolveWorktreeBaseRemote({ cwd: project, refName: "main" }));
  }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(layerNode)))),
);
