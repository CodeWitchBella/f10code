import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { VmId } from "@t3tools/contracts/vm";
import { vmLocalOnlyPrefix, vmStartRef, vmThreadRefPrefix } from "@t3tools/vm-firecracker/git-refs";
import { VM_GIT_REMOTE_URL } from "@t3tools/vm-firecracker/proxy";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { hostGuest } from "../../testkit/hostGuest.ts";
import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VmBranches from "./VmBranches.ts";
import * as VmTaskFiles from "./VmTaskFiles.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";

const START_ISO = "2026-12-30T00:00:00.000Z";
const START = DateTime.makeUnsafe(START_ISO);
const PROJECT = ProjectId.make("project");
const parent = makeThread(ThreadId.make("parent"), START, {
  projectId: PROJECT,
  isolation: "vm",
  branch: "f10/parent",
});
const child = VmId.make("child");

it.live("hands a VM's files to another as they are, and says what changed since", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runner = yield* ProcessRunner.make();
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vm-task-files-" });
    const project = path.join(root, "project");
    const guest = path.join(root, "guest");
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      runner
        .run({
          command: "git",
          args: [
            "-c",
            "commit.gpgsign=false",
            "-c",
            "user.name=T",
            "-c",
            "user.email=t@e",
            ...args,
          ],
          cwd,
        })
        .pipe(Effect.map(({ stdout }) => stdout.trim()));
    const write = (name: string, text: string) =>
      fileSystem.writeFileString(path.join(guest, name), text);

    yield* git(root, "init", "--quiet", "--initial-branch=main", project);
    yield* git(project, "commit", "--quiet", "--allow-empty", "-m", "initial");
    yield* git(root, "clone", "--quiet", project, guest);
    // What the git route does with a local-only push.
    yield* git(project, "config", "receive.advertisePushOptions", "true");
    yield* fileSystem.writeFileString(
      path.join(project, ".git", "hooks", "post-receive"),
      `#!/bin/sh
[ "$GIT_PUSH_OPTION_0" = local-only ] || exit 1
while read -r _ new ref; do
  git update-ref "${vmLocalOnlyPrefix(VmId.make(parent.id))}\${ref#refs/heads/}" "$new"
  git update-ref -d "$ref"
done
`,
      { mode: 0o755 },
    );
    yield* git(guest, "config", `url.${project}.insteadOf`, VM_GIT_REMOTE_URL);
    yield* write("tracked", "committed");
    yield* write(".gitignore", "ignored");
    yield* git(guest, "add", ".");
    yield* git(guest, "commit", "--quiet", "-m", "never pushed");
    yield* write("tracked", "edited");
    yield* write("new", "new");
    yield* write("ignored", "ignored");
    const status = git(guest, "status", "--porcelain");
    const before = yield* status;

    yield* Effect.gen(function* () {
      const files = yield* VmTaskFiles.VmTaskFiles;
      const branches = yield* VmBranches.VmBranches;
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:project"),
        aggregateKind: "project",
        aggregateId: PROJECT,
        type: "project.created",
        occurredAt: START_ISO,
        commandId: CommandId.make("command:project"),
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId: PROJECT,
          title: "Project",
          workspaceRoot: project,
          defaultModelSelection: null,
          scripts: [],
          createdAt: START_ISO,
          updatedAt: START_ISO,
        },
      });
      const taken = yield* files.take(parent);
      assert.equal(taken.head, yield* git(guest, "rev-parse", "HEAD"));
      assert.equal(yield* status, before);
      assert.equal(
        yield* git(project, "ls-tree", "--name-only", taken.changes!),
        ".gitignore\nnew\ntracked",
      );
      assert.equal(yield* git(project, "show", `${taken.changes}:tracked`), "edited");
      assert.equal(yield* git(project, "for-each-ref", "refs/t3"), "", "left what it used once");

      const { branch } = yield* branches.startFromFiles({
        vmId: child,
        cwd: project,
        branch: "f10/task",
        files: taken,
      });
      assert.equal(yield* git(project, "rev-parse", vmStartRef(child, branch)), taken.head);
      const { undo } = yield* files.begin({ parent, child: { vmId: child, branch }, files: taken });
      const send = files.send({ from: parent, to: child });
      assert.deepEqual(yield* send, Option.none());

      yield* git(guest, "add", ".");
      yield* git(guest, "commit", "--quiet", "-m", "more");
      yield* write("tracked", "edited again");
      yield* fileSystem.remove(path.join(guest, "new"));
      const unsent = Option.getOrThrow(yield* send);
      yield* unsent.undo;
      const sent = Option.getOrThrow(yield* send);
      assert.equal(
        VmTaskFiles.vmSentFilesNote(sent, "the sender's"),
        'Files changed in the sender\'s VM, committed or not: D "new", M "tracked". Yours are as you left them. To get these: `git fetch origin refs/t3/files/f10/parent`. `FETCH_HEAD` is then the last commit there, with the uncommitted files on top as one more commit.',
      );
      assert.deepEqual(yield* send, Option.none());

      yield* undo;
      assert.notInclude(yield* git(project, "for-each-ref", "refs/t3"), "/files/");
      yield* branches.forget({ vmId: child, cwd: project });
      assert.equal(yield* git(project, "for-each-ref", vmThreadRefPrefix(child)), "");
    }).pipe(
      Effect.provide(
        Layer.mergeAll(VmTaskFiles.layer, VmBranches.layer).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.effect(
                VmRuntime,
                Effect.map(VmRuntime, (runtime) => ({
                  ...runtime,
                  state: () => Stream.make({ status: "running" as const }),
                })),
              ),
              Layer.effect(
                VmThreadWorkspace,
                Effect.map(VmThreadWorkspace, (workspace) => ({
                  ...workspace,
                  prepare: ({ vmId }) => Effect.succeed(hostGuest(runner, vmId, guest)),
                })),
              ),
              GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer)),
            ),
          ),
          Layer.provideMerge(ProjectStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
          Layer.provide(ServerConfig.layerTest(root, root)),
          Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
