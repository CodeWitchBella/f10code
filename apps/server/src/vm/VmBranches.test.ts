import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { type OrchestrationV2LaunchLocalChanges, VmId } from "@t3tools/contracts";
import {
  mirrorPrefix,
  pullRequestHeadRef,
  pushMirrorPrefix,
  remoteHeadRefs,
  vmLocalOnlyRef,
  vmPushedRef,
  vmStartRef,
  vmThreadRefPrefix,
  vmUncommittedRef,
} from "@t3tools/vm-firecracker/git-refs";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as ProcessLauncher from "../process/ProcessLauncher.ts";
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

// As the server starts Git, with the hooks and commands of a repository's config off.
const layerHost = layer.pipe(
  Layer.provideMerge(ProcessLauncher.layerServer),
  Layer.provideMerge(layerNode),
);

/** A project folder whose `main` has two commits that origin lacks. */
const folderAhead = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-folder-" });
  const project = path.join(root, "project");
  const origin = path.join(root, "origin.git");
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const git = (...args: ReadonlyArray<string>) =>
    driver
      .execute({
        operation: "test",
        cwd: project,
        args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      })
      .pipe(Effect.map(({ stdout }) => stdout.replace(/\n$/u, "")));
  const write = (name: string, text: string) =>
    fileSystem.writeFileString(path.join(project, name), text);
  yield* fileSystem.makeDirectory(path.join(project, "dir"), { recursive: true });
  yield* git("init", "-q", "-b", "main");
  yield* git("init", "-q", "--bare", "-b", "main", origin);
  for (const name of ["edited", "staged", "deleted", "dir/moved", "script"]) {
    yield* write(name, `${name}\n`);
  }
  yield* write(".gitignore", "ignored\n");
  yield* git("add", "-A");
  yield* git("commit", "-q", "-m", "init");
  yield* git("remote", "add", "origin", origin);
  yield* git("push", "-q", "-u", "origin", "main");
  for (const message of ["one", "two"]) yield* git("commit", "-q", "--allow-empty", "-m", message);
  /** Everything of the user's that a launch must leave alone. */
  const untouched = Effect.gen(function* () {
    const index = yield* fileSystem.readFile(path.join(project, ".git/index"));
    return {
      index: Buffer.from(index).toString("base64"),
      files: (yield* fileSystem.readDirectory(path.join(project, ".git")))
        .filter((name) => name !== "objects" && name !== "refs")
        .toSorted(),
      head: yield* fileSystem.readFileString(path.join(project, ".git/HEAD")),
      refs: yield* git("for-each-ref", "refs/heads", "refs/stash", "refs/remotes", "refs/tags"),
      status: yield* git("status", "--porcelain=v2", "--untracked-files=all"),
    };
  });
  return { project, origin, git, write, untouched, path, fileSystem };
});

it.live(
  "records the project folder's commits and files for one VM and leaves the folder alone",
  () =>
    Effect.gen(function* () {
      const { project, git, write, untouched, path, fileSystem } = yield* folderAhead();
      const branches = yield* VmBranches.VmBranches;
      // Nothing the repository's config names may run or write.
      const hook = path.join(project, ".git/hooks/post-index-change");
      yield* fileSystem.makeDirectory(path.dirname(hook), { recursive: true });
      yield* fileSystem.writeFileString(hook, `#!/bin/sh\ntouch '${project}/hook-ran'\n`);
      yield* fileSystem.chmod(hook, 0o755);
      yield* git("config", "core.fsmonitor", hook);
      yield* git("config", "core.splitIndex", "true");
      yield* write("edited", "stashed\n");
      yield* git("stash", "-q");
      yield* write("edited", "edited twice\n");
      yield* write("staged", "in the index\n");
      yield* git("add", "staged");
      yield* write("staged", "and since\n");
      yield* fileSystem.remove(path.join(project, "deleted"));
      yield* git("mv", "dir/moved", "dir/new name");
      // The tests run with `core.fileMode` off.
      yield* git("update-index", "--chmod=+x", "script");
      yield* fileSystem.symlink("nowhere", path.join(project, "link"));
      yield* write('dir/ünt"racked', "untracked\n");
      yield* write("ignored", "secret\n");
      // Git then calls the branch `heads/main` where it prints a short name.
      yield* git("tag", "main", "HEAD~1");
      const before = yield* untouched;

      const { head, branch, fingerprint, ...shown } = yield* branches.localChanges(
        path.join(project, "dir"),
      );
      assert.deepEqual(shown, {
        unpushedCommits: 2,
        uncommittedFiles: 8,
        newFiles: { count: 3, names: ["dir/new name", 'dir/ünt"racked', "link"] },
        remoteAhead: false,
      });
      assert.equal(head, yield* git("rev-parse", "refs/heads/main"));
      assert.equal(branch, "main");
      const at = { head: head!, branch: branch!, fingerprint };
      // The launch starts from the commit without asking the remote for a branch of that name.
      const driver = yield* GitVcsDriver.GitVcsDriver;
      assert.isNull(yield* driver.resolveWorktreeBaseRemote({ cwd: project, refName: head! }));
      yield* branches.captureFolder({ vmId, cwd: project, shown: at, existing: false });
      const start = (options: { readonly fromFolder?: boolean; readonly name: string }) =>
        branches.start({
          vmId,
          cwd: project,
          branch: options.name,
          startPoint: "main",
          anyName: false,
          fromFolder: options.fromFolder === true,
        });
      // Another branch in the same VM doesn't start from the folder.
      assert.equal((yield* Effect.flip(start({ name: "other" })))._tag, "VmBranchStartError");
      yield* start({ name: "new", fromFolder: true });
      yield* branches.rename({ vmId, cwd: project, oldBranch: "new", newBranch: "renamed" });
      assert.equal(yield* git("rev-parse", vmStartRef(vmId, "renamed")), head);
      const changes = vmUncommittedRef(vmId, "renamed");
      assert.equal(yield* git("rev-parse", `${changes}^`), head);
      assert.deepEqual(
        (yield* git(
          "-c",
          "core.quotePath=false",
          "diff-tree",
          "-r",
          "--no-renames",
          head!,
          changes,
        ))
          .split("\n")
          .map((line) => line.replace(/^:(\d+) (\d+) \S+ \S+ (\w)\t/u, "$1 $2 $3 ")),
        [
          "100644 000000 D deleted",
          "100644 000000 D dir/moved",
          "000000 100644 A dir/new name",
          '000000 100644 A "dir/ünt\\"racked"',
          "100644 100644 M edited",
          "000000 120000 A link",
          "100644 100755 M script",
          "100644 100644 M staged",
        ],
      );
      assert.equal(yield* git("show", `${changes}:staged`), "and since");
      assert.deepEqual(yield* untouched, before);
      assert.isFalse(yield* fileSystem.exists(path.join(project, "hook-ran")));

      // Only that VM may have the folder's commit, until it is on the remote.
      const child = branches.startFromVm({
        vmId: VmId.make("child"),
        cwd: project,
        branch: "task",
        from: { vmId, branch: "renamed" },
      });
      assert.include((yield* Effect.flip(child)).message, 'Push "renamed" first');
      yield* git("push", "-q", "origin", "refs/heads/main:elsewhere");
      yield* child;

      yield* branches.forget({ vmId, cwd: project });
      assert.equal(yield* git("for-each-ref", vmThreadRefPrefix(vmId)), "");
    }).pipe(Effect.scoped, Effect.provide(layerHost)),
);

it.live("refuses a project folder that can't go into a VM as the user was shown", () =>
  Effect.gen(function* () {
    const { project, git, write, untouched, path, fileSystem } = yield* folderAhead();
    const branches = yield* VmBranches.VmBranches;
    const look = branches.localChanges(project).pipe(
      Effect.map(({ head, branch, fingerprint }) => ({
        head: head!,
        branch: branch!,
        fingerprint,
      })),
    );
    const shown = yield* look;
    const refusal = Effect.fnUntraced(function* (
      existing = false,
      at: OrchestrationV2LaunchLocalChanges = shown,
    ) {
      const before = yield* untouched;
      const error = yield* branches
        .captureFolder({ vmId, cwd: project, shown: at, existing })
        .pipe(Effect.flip);
      assert.deepEqual(yield* untouched, before);
      assert.equal(yield* git("for-each-ref", vmThreadRefPrefix(vmId)), "");
      return error._tag === "VmLocalChangesError" ? [error.reason, ...(error.files ?? [])] : error;
    });
    const problem = branches
      .localChanges(project)
      .pipe(Effect.map((state) => state.problem && [state.problem.reason, ...state.problem.files]));

    yield* git("commit", "-q", "--allow-empty", "-m", "since");
    assert.deepEqual(yield* refusal(), ["moved"]);
    yield* git("reset", "-q", "--soft", shown.head);
    yield* git("switch", "-q", "-c", "same-commit");
    assert.deepEqual(yield* refusal(), ["moved"]);
    yield* git("switch", "-q", "--detach");
    assert.deepEqual(yield* problem, ["detached"]);
    yield* git("switch", "-q", "main");

    // Written after the user looked, it can be a secret, so also when there are as many files.
    yield* fileSystem.makeDirectory(path.join(project, "feature"));
    yield* write("feature/one.ts", "one");
    const withOne = yield* look;
    yield* git("add", "feature/one.ts");
    assert.deepEqual(yield* look, withOne, "staged, and the same for a VM");
    yield* git("rm", "-q", "--cached", "feature/one.ts");
    yield* fileSystem.rename(
      path.join(project, "feature/one.ts"),
      path.join(project, "feature/.env"),
    );
    assert.deepEqual(yield* refusal(false, withOne), [
      "files-changed",
      "feature/.env",
      "feature/one.ts",
    ]);
    const unknown = { ...shown, fingerprint: "of an earlier server" };
    assert.deepEqual(yield* refusal(false, unknown), ["files-changed"]);
    yield* fileSystem.remove(path.join(project, "feature"), { recursive: true });

    yield* git("worktree", "add", "-q", "dir/checkout", "same-commit");
    assert.deepEqual(yield* problem, ["linked-worktrees", "dir/checkout"]);
    yield* git("worktree", "remove", "dir/checkout");
    yield* write("unreadable", "");
    yield* fileSystem.chmod(path.join(project, "unreadable"), 0);
    assert.deepEqual(yield* problem, ["unreadable", "unreadable"]);
    yield* fileSystem.remove(path.join(project, "unreadable"));
    yield* fileSystem.makeDirectory(path.join(project, "data"));
    yield* write("data/.gitignore", "*\n");
    yield* fileSystem.chmod(path.join(project, "data"), 0);
    assert.deepEqual(yield* problem, ["unreadable", "data/"]);
    yield* write(".git/info/exclude", "data/\n");
    assert.isUndefined(yield* problem, "ignored itself");
    yield* fileSystem.chmod(path.join(project, "data"), 0o755);
    yield* fileSystem.remove(path.join(project, "data"), { recursive: true });

    // A repository inside the folder, which Git would add as a commit nobody can fetch.
    yield* fileSystem.makeDirectory(path.join(project, "dir/inner"));
    yield* git("init", "-q", "dir/inner");
    yield* git("-C", "dir/inner", "commit", "-q", "--allow-empty", "-m", "inner");
    assert.deepEqual(yield* problem, ["submodules", "dir/inner"]);
    assert.deepEqual(yield* refusal(), ["submodules", "dir/inner"]);
    // As a submodule it is fine while it is clean.
    yield* git("add", "dir/inner");
    yield* git("commit", "-q", "-m", "submodule");
    assert.isUndefined(yield* problem);
    yield* fileSystem.writeFileString(path.join(project, "dir/inner/file"), "new");
    assert.deepEqual(yield* problem, ["submodules", "dir/inner"]);
    yield* git("reset", "-q", "--hard", shown.head);
    yield* fileSystem.remove(path.join(project, "dir/inner"), { recursive: true });

    yield* write(".gitattributes", "*.bin filter=lfs\n");
    yield* write("large.bin", "content");
    assert.deepEqual(yield* problem, ["lfs", "large.bin"]);
    assert.deepEqual(yield* refusal(), ["lfs", "large.bin"]);
    yield* fileSystem.remove(path.join(project, "large.bin"));
    // As a commit has it, even when a later one takes it back.
    yield* write(
      "large.bin",
      `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 7\n`,
    );
    yield* git("-c", "filter.lfs.clean=cat", "add", "large.bin");
    yield* git("commit", "-q", "-m", "large");
    yield* git("rm", "-q", "large.bin");
    yield* git("commit", "-q", "-m", "not large");
    const withLfs = yield* look;
    assert.deepEqual(yield* problem, ["lfs-unpushed", "large.bin"]);
    assert.deepEqual(yield* refusal(false, withLfs), ["lfs-unpushed", "large.bin"]);
    yield* git("reset", "-q", "--hard", shown.head);

    yield* write("huge", "");
    yield* fileSystem.truncate(path.join(project, "huge"), 51 * 1024 * 1024);
    assert.deepEqual((yield* problem)?.slice(0, 2), ["too-big", "huge"]);
    assert.deepEqual(yield* refusal(), yield* problem);
    yield* fileSystem.remove(path.join(project, "huge"));

    // The remote's branch, unlike a new one, has to be one that the folder's commits go on.
    yield* git("push", "-q", "origin", "main");
    yield* git("reset", "-q", "--hard", "HEAD~1");
    const behind = yield* look;
    assert.isTrue((yield* branches.localChanges(project)).remoteAhead);
    assert.deepEqual(yield* refusal(true, behind), ["remote-ahead"]);
    yield* branches.captureFolder({ vmId, cwd: project, shown: behind, existing: false });
    yield* branches.dropFolder({ vmId, cwd: project });
    yield* git("push", "-q", "-f", "origin", "main");
    yield* branches.captureFolder({ vmId, cwd: project, shown: behind, existing: true });
    assert.equal(yield* git("rev-parse", vmStartRef(vmId, "main")), behind.head);
    yield* branches.dropFolder({ vmId, cwd: project });
    assert.equal(yield* git("for-each-ref", vmThreadRefPrefix(vmId)), "");

    yield* write("edited", "ours");
    yield* git("commit", "-q", "-a", "-m", "ours");
    yield* git("switch", "-q", "-c", "theirs", "HEAD~1");
    yield* write("edited", "theirs");
    yield* git("commit", "-q", "-a", "-m", "theirs");
    yield* Effect.ignore(git("merge", "-q", "main"));
    assert.deepEqual(yield* problem, ["conflicts", "edited"]);
  }).pipe(Effect.scoped, Effect.provide(layerHost)),
);

it.live("refuses a file written while the project folder is captured", () =>
  Effect.gen(function* () {
    const { project, git, write } = yield* folderAhead();
    yield* write("edited", "edited twice\n");
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const layerWritesMeanwhile = VmBranches.layer.pipe(
      Layer.provide(
        Layer.succeed(GitVcsDriver.GitVcsDriver, {
          ...driver,
          execute: (input) =>
            input.args.includes("add")
              ? write(".env", "secret").pipe(Effect.orDie, Effect.andThen(driver.execute(input)))
              : driver.execute(input),
        }),
      ),
      Layer.provide(ServerConfig.layerTest(project, { prefix: "t3-vm-meanwhile-" })),
    );
    const error = yield* Effect.gen(function* () {
      const branches = yield* VmBranches.VmBranches;
      const { head, branch, fingerprint } = yield* branches.localChanges(project);
      const shown = { head: head!, branch: branch!, fingerprint };
      return yield* branches
        .captureFolder({ vmId, cwd: project, shown, existing: false })
        .pipe(Effect.flip);
    }).pipe(Effect.provide(layerWritesMeanwhile, { local: true }));
    assert.deepInclude(error, { reason: "files-changed", files: [".env"] });
    assert.equal(yield* git("for-each-ref", vmThreadRefPrefix(vmId)), "");
  }).pipe(Effect.scoped, Effect.provide(layerHost)),
);

it.live("knows the captures that no thread came of, of this server only", () =>
  Effect.gen(function* () {
    const { project, git, path, fileSystem } = yield* folderAhead();
    const homes = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-homes-" });
    // Several servers with a state of their own and one repository.
    const on = <A, E, R>(home: string, use: Effect.Effect<A, E, R>) =>
      use.pipe(
        Effect.provide(
          VmBranches.layer.pipe(
            Layer.provide(ServerConfig.layerTest(project, path.join(homes, home))),
          ),
          { local: true },
        ),
      );
    const branches = VmBranches.VmBranches;
    const capture = (id: string) =>
      branches.use((service) =>
        Effect.gen(function* () {
          const { head, branch, fingerprint } = yield* service.localChanges(project);
          yield* service.captureFolder({
            vmId: VmId.make(id),
            cwd: project,
            shown: { head: head!, branch: branch!, fingerprint },
            existing: true,
          });
        }),
      );
    const unclaimed = branches
      .use((service) => service.unclaimedFolders)
      .pipe(Effect.map((folders) => folders.map((folder) => folder.vmId).toSorted()));

    yield* on("ours", Effect.andThen(capture("crashed"), capture("claimed")));
    yield* on("theirs", capture("launching"));
    yield* on(
      "ours",
      branches.use((service) => service.keepFolder(VmId.make("claimed"))),
    );
    assert.deepEqual(yield* on("ours", unclaimed), ["crashed"]);
    yield* fileSystem.copy(path.join(homes, "theirs"), path.join(homes, "copy"));
    assert.deepEqual(yield* on("copy", unclaimed), [], "a copied state doesn't own them");

    const refs = (id: string) => git("for-each-ref", vmThreadRefPrefix(VmId.make(id)));
    const kept = yield* Effect.all([refs("claimed"), refs("launching")]);
    yield* on(
      "ours",
      branches.use((service) => service.dropFolder({ vmId: VmId.make("crashed"), cwd: project })),
    );
    assert.equal(yield* refs("crashed"), "");
    assert.deepEqual(yield* Effect.all([refs("claimed"), refs("launching")]), kept);
    assert.deepEqual(yield* on("ours", unclaimed), []);
  }).pipe(Effect.scoped, Effect.provide(layerHost)),
);
