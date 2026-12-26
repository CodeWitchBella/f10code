import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { VmId } from "@t3tools/contracts";
import {
  mirrorPrefix,
  pullRequestHeadRef,
  pushMirrorPrefix,
  remoteHeadRefs,
  vmLocalOnlyRef,
  vmPushedRef,
  vmStartRef,
} from "@t3tools/vm-firecracker/git-refs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VmBranches from "./VmBranches.ts";

const vmId = VmId.make("thread:vm/branches");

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
      branches.start({ vmId, cwd: project, anyName: false, ...input });
    assert.include(
      (yield* start({ branch: "new", startPoint: "main" }).pipe(Effect.flip)).message,
      '"main" isn\'t there yet. Push it first',
    );
    assert.deepEqual(yield* start({ branch: "t3code/tmp", startPoint: "origin/main" }), {
      branch: "t3code/tmp",
    });
    assert.equal(yield* git(project, "rev-parse", vmStartRef(vmId, "t3code/tmp")), pushed);
    // A name that a branch or another thread has is no free one, though neither is on origin.
    const taken = yield* start({ branch: "fix", startPoint: "origin/main" }).pipe(Effect.flip);
    assert.include(taken.message, 'There is already a branch "fix"');
    yield* branches.start({
      vmId: VmId.make("other"),
      cwd: project,
      branch: "fix-1",
      startPoint: "origin/main",
      anyName: true,
    });
    const renamed = yield* branches.rename({
      vmId,
      cwd: project,
      oldBranch: "t3code/tmp",
      newBranch: "fix",
    });
    assert.deepEqual(renamed, { branch: "fix-2" });
    assert.equal(yield* git(project, "rev-parse", vmStartRef(vmId, "fix-2")), pushed);

    // A task's new VM starts where the branch of its parent's would start in one.
    const child = VmId.make("child");
    const startsAt = Effect.fnUntraced(function* () {
      const { branch } = yield* branches.startFromVm({
        vmId: child,
        cwd: project,
        branch: "task",
        from: { vmId, branch: "fix-2" },
      });
      const commit = yield* git(project, "rev-parse", vmStartRef(child, branch));
      yield* branches.drop({ vmId: child, cwd: project, branch });
      return commit;
    });
    const mirrored = `${mirrorPrefix("origin")}fix-2`;
    yield* git(project, "update-ref", mirrored, "main");
    assert.equal(yield* startsAt(), pushed, "someone else's branch of that name");
    yield* git(project, "update-ref", vmPushedRef(vmId, "fix-2"), "main~1");
    assert.equal(yield* startsAt(), yield* git(project, "rev-parse", "main"));
    yield* git(project, "update-ref", "-d", mirrored);
    assert.equal(yield* startsAt(), pushed, "gone on the remote");
    yield* git(project, "update-ref", "-d", vmPushedRef(vmId, "fix-2"));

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
    assert.deepEqual(yield* find("late"), { remote: "remote", served: true, asked: true });
    assert.deepEqual(yield* find("fix"), { remote: "remote", served: false, asked: true });

    // What a pull request is from: only what this VM pushed, to where its pushes go.
    const ends = (branch: string, of = vmId) =>
      branches.pullRequestEnds({ cwd: project, vmId: of, branch });
    const head = {
      kind: "branch",
      remote: "origin",
      address: origin,
      branch: "fix-2",
    } as const;
    assert.deepEqual(yield* ends("fix-2"), {
      kind: "remote",
      address: origin,
      head: { ...head, pushed: false },
    });
    yield* git(project, "update-ref", vmPushedRef(vmId, "fix-2"), "main~1");
    assert.deepInclude(yield* ends("fix-2"), { head: { ...head, pushed: true } });
    assert.deepInclude(yield* ends("fix-2", VmId.make("other")), {
      head: { ...head, pushed: false },
    });
    assert.deepInclude(yield* ends("stale"), {
      head: { kind: "branch", remote: "fork", address: fork, branch: "stale", pushed: false },
    });
    // A Git that fails is no project without a remote.
    assert.equal(
      (yield* branches
        .pullRequestEnds({ cwd: origin.replace(/[^/]+$/u, ""), vmId, branch: "fix-2" })
        .pipe(Effect.flip))._tag,
      "GitCommandError",
    );
    yield* git(project, "config", "branch.pr.t3-pull-request", "https://github.com/a/b/pull/1");
    assert.deepInclude(yield* ends("pr"), { head: { kind: "refused" } });
    const onRemote = (branch: string, pushedTo?: string) =>
      branches.onRemote({ cwd: project, branch, ...(pushedTo === undefined ? {} : { pushedTo }) });
    assert.deepEqual(
      yield* Effect.all([
        onRemote("late"),
        onRemote("stale"),
        onRemote("lat*"),
        onRemote("stale", "fork"),
      ]),
      [true, false, false, true],
    );

    yield* git(project, "update-ref", vmLocalOnlyRef(vmId, "fix-2"), "HEAD");
    for (const branch of ["fix-2", "pr"]) {
      yield* git(project, "update-ref", pullRequestHeadRef(branch), "HEAD");
    }
    yield* branches.forget({ vmId, cwd: project, unusedBranch: "fix-2" });
    assert.equal(
      yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/pull-request"),
      pullRequestHeadRef("pr"),
    );
    assert.equal(
      yield* git(project, "for-each-ref", "--format=%(refname)", "refs/t3/vm"),
      vmStartRef(VmId.make("other"), "fix-1"),
    );
    assert.equal(yield* heads, before);

    // Without an origin, the repository's own branches are what a VM gets.
    yield* git(project, "remote", "rename", "origin", "github");
    const several = yield* start({ branch: "new", startPoint: "main" }).pipe(Effect.flip);
    assert.include(several.message, "Name one of them origin");
    yield* git(project, "remote", "remove", "github");
    yield* git(project, "remote", "remove", "fork");
    assert.deepEqual(yield* find("fix"), { remote: "none", served: true, asked: true });
    yield* start({ branch: "new", startPoint: "main" });
    assert.equal(yield* heads, before);
    yield* git(project, "update-ref", vmPushedRef(vmId, "fix-2"), "main");
    assert.equal(yield* startsAt(), yield* git(project, "rev-parse", "main"), "deleted since");
    // A setting for a remote, which a user can have for all repositories, makes none.
    yield* git(project, "config", "remote.origin.prune", "true");
    assert.isNull(yield* driver.resolveWorktreeBaseRemote({ cwd: project, refName: "main" }));
  }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(layerNode)))),
);

it.live("lists the remote's branches for a VM, and what the folder's branch has beyond them", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-branch-list-" });
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const branches = yield* VmBranches.VmBranches;
    const git = (...args: ReadonlyArray<string>) =>
      driver
        .execute({
          operation: "test",
          cwd: root,
          args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    const list = (input: { query?: string } = {}) =>
      branches.list({ cwd: root, refKind: "vm", ...input }).pipe(Effect.map(({ refs }) => refs));
    const listed = Effect.map(list(), (refs) =>
      refs.map(({ name, isDefault }) => (isDefault ? `${name}*` : name)),
    );
    yield* git("init", "-q", "-b", "main");
    yield* git("commit", "-q", "--allow-empty", "-m", "init");
    yield* git("switch", "-q", "-c", "local-only");
    yield* git("commit", "-q", "--allow-empty", "-m", "unpushed");
    assert.deepEqual((yield* listed).toSorted(), ["local-only*", "main"]);
    assert.deepEqual(yield* branches.defaultBranch(root), { remote: null, branch: "local-only" });

    // Before the mirror's first fetch, what the user's own fetches left.
    yield* git("remote", "add", "origin", "https://user:token@example.com/app.git");
    yield* git("update-ref", "refs/remotes/origin/main", "main");
    assert.deepEqual(yield* listed, ["main"]);

    const trunk = yield* git("commit-tree", "-m", "trunk", "-p", "main", "main^{tree}");
    yield* git("update-ref", `${mirrorPrefix("origin")}main`, "main");
    yield* git("update-ref", `${mirrorPrefix("origin")}trunk`, trunk);
    yield* git("update-ref", `${mirrorPrefix("origin")}maintenance`, "main");
    const address = new Map([["remote.origin.url", "https://example.com/app.git"]]);
    const head = remoteHeadRefs(address, "origin")?.branch ?? "";
    yield* git("symbolic-ref", head, `${mirrorPrefix("origin")}trunk`);
    assert.deepEqual((yield* listed)[0], "trunk*");

    yield* git("branch", "-f", "main", "local-only");
    const [main, ...others] = yield* list({ query: "main" });
    assert.deepInclude(main, { name: "main", unpushedCommits: 1 });
    assert.deepEqual(
      others.map(({ name }) => name),
      ["maintenance"],
    );
    assert.isEmpty(yield* list({ query: "local-only" }));
  }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(layerNode)))),
);

it.live("takes the default branch only from the remote, and lists what a VM gets from a fork", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-default-branch-" });
    const [origin, project] = [`${root}/origin`, `${root}/project`];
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
    const listed = (fetch: boolean) =>
      branches
        .list({ cwd: project, refKind: "vm", fetch })
        .pipe(
          Effect.map(({ refs }) =>
            refs.map(({ name, isDefault }) => (isDefault ? `${name}*` : name)).toSorted(),
          ),
        );
    yield* git(root, "init", "-q", "-b", "develop", origin);
    yield* git(origin, "commit", "-q", "--allow-empty", "-m", "init");
    yield* git(origin, "branch", "main");
    yield* git(root, "init", "-q", "-b", "main", project);
    yield* git(project, "remote", "add", "origin", origin);
    yield* git(project, "fetch", "-q", "origin");
    // Stale, as a clone from before the default branch changed has it.
    yield* git(project, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    assert.deepEqual(yield* listed(false), ["develop", "main"]);
    assert.deepEqual(yield* listed(true), ["develop*", "main"]);
    assert.deepEqual(yield* branches.defaultBranch(project), {
      remote: "origin",
      branch: "develop",
    });

    yield* git(project, "remote", "add", "fork", `${root}/fork`);
    yield* git(project, "config", "remote.pushDefault", "fork");
    for (const name of ["main", "feature"]) {
      const ref = `${pushMirrorPrefix("fork")}${name}`;
      yield* git(project, "update-ref", ref, "refs/remotes/origin/main");
    }
    assert.deepEqual(yield* listed(true), ["develop*", "feature", "main"]);

    yield* git(project, "remote", "set-url", "origin", `${root}/gone`);
    assert.isNull(yield* branches.defaultBranch(project));
    const mirrored = `${mirrorPrefix("origin")}develop`;
    yield* git(project, "update-ref", mirrored, "refs/remotes/origin/develop");
    const address = new Map([["remote.origin.url", `${root}/gone`]]);
    yield* git(project, "symbolic-ref", remoteHeadRefs(address, "origin")?.branch ?? "", mirrored);
    assert.deepEqual(yield* branches.defaultBranch(project), {
      remote: "origin",
      branch: "develop",
    });
  }).pipe(Effect.scoped, Effect.provide(layer.pipe(Layer.provideMerge(layerNode)))),
);
