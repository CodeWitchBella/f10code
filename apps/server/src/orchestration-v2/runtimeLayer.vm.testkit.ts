import { assert, it } from "@effect/vitest";
import { CommandId, MessageId, NodeId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import { type VmAccessChange, type VmAccessOverrides, VmId } from "@t3tools/contracts/vm";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import { FakeVmRuntime } from "@t3tools/vm-firecracker/testing";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VmTaskAccess from "../vm/VmTaskAccess.ts";
import { VmTaskRaises } from "../vm/VmTaskRaises.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { claimedVmMember, vmIdOf, vmRecordOf, vmTreeOf, withVmAccess } from "../vm/VmMembers.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { layerProjectDeletionTest, modelSelection } from "./runtimeLayer.test.ts";

// Suspended: `layerProjectDeletionTest` is not yet initialized while runtimeLayer.test.ts imports this module.
it.layer(Layer.suspend(() => layerProjectDeletionTest))(
  "project deletion during thread commands",
  (it) => {
    it.effect("deleting a VM thread deletes its VM and its transcript mirror", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { baseDir } = yield* ServerConfig.ServerConfig;
        const vm = yield* FakeVmRuntime;
        const threadId = ThreadId.make("vm-cleanup-thread");
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("vm-cleanup-create"),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make("vm-cleanup-project"),
          title: "VM thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: "t3/vm-cleanup",
          worktreePath: null,
          isolation: "vm",
        });
        const mirror = path.join(baseDir, "vm", "mirrors", threadId);
        yield* fileSystem.makeDirectory(path.join(mirror, "projects"), { recursive: true });

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("vm-cleanup-delete"),
          threadId,
        });
        yield* worker.drain();

        assert.deepInclude(yield* vm.calls, { type: "delete", vmId: VmId.make(threadId) });
        assert.isFalse(yield* fileSystem.exists(mirror));
      }),
    );

    it.effect("a VM several threads work in goes with the last of them, and stays closed", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const vm = yield* FakeVmRuntime;
        const projectId = ProjectId.make("vm-shared-project");
        const first = ThreadId.make("vm-shared-first");
        const second = ThreadId.make("vm-shared-second");
        const outside = ThreadId.make("vm-shared-outside");
        const vmId = VmId.make(first);
        const create = (
          threadId: ThreadId,
          options: { readonly projectId?: ProjectId; readonly branch?: string; vmId?: VmId } = {},
        ) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`vm-shared-create:${threadId}:${JSON.stringify(options)}`),
            createdBy: "agent",
            creationSource: "server",
            threadId,
            projectId,
            title: "VM thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "t3/vm-shared",
            worktreePath: null,
            isolation: "vm",
            ...options,
          });
        const remove = (threadId: ThreadId) =>
          orchestrator
            .dispatch({
              type: "thread.delete",
              commandId: CommandId.make(`vm-shared-delete:${threadId}`),
              threadId,
            })
            .pipe(Effect.andThen(worker.drain()));
        const deletions = vm.calls.pipe(
          Effect.map((calls) =>
            calls.filter((call) => call.type === "delete" && call.vmId === vmId),
          ),
        );

        yield* create(first);
        yield* create(outside);
        for (const refused of [
          { projectId: ProjectId.make("vm-shared-other-project"), vmId },
          { branch: "t3/other", vmId },
          { vmId: VmId.make("vm-shared-unknown") },
        ]) {
          yield* create(second, refused).pipe(Effect.flip);
        }
        yield* create(second, { vmId });

        // A native subagent's thread ends without its parent's VM.
        const subagent = ThreadId.make("vm-shared-subagent");
        // One from before native subagents named their VM, and one it starts now.
        const older = ThreadId.make("vm-shared-older-subagent");
        const nested = ThreadId.make("vm-shared-nested-subagent");
        const now = yield* DateTime.now;
        const subagentThread = (id: ThreadId, parentThreadId: ThreadId, ownVmId?: VmId) =>
          makeThread(id, now, {
            projectId,
            creationSource: "provider",
            isolation: "vm",
            ...(ownVmId === undefined ? {} : { vmId: ownVmId }),
            lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: first },
          });
        const olderThread = subagentThread(older, second);
        const threads = [
          subagentThread(subagent, second, vmId),
          olderThread,
          makeSubagentChildThread({
            parentThread: olderThread,
            childThreadId: nested,
            parentNodeId: NodeId.make("node:vm-shared-nested"),
            activeProviderThreadId: null,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            title: "Nested",
            now,
            createdBy: "agent",
            creationSource: "provider",
          }),
        ];
        yield* (yield* EventSink.EventSinkV2).write({
          events: threads.map((thread) => threadCreatedEvent(`${thread.id}-created`, thread, now)),
        });
        for (const { id } of threads) {
          assert.equal(yield* vmIdOf(id), vmId);
          assert.equal((yield* vmRecordOf(id))?.id, first);
        }
        assert.isUndefined(yield* claimedVmMember(vmId, subagent));
        yield* remove(subagent);
        assert.deepEqual(yield* deletions, []);

        assert.equal(yield* claimedVmMember(vmId, undefined), first);
        assert.equal(yield* claimedVmMember(vmId, second), second);
        // Whatever a guest claims, its requests never count as a thread outside its VM.
        for (const claim of [outside, "vm-shared-unknown", ""]) {
          assert.isUndefined(yield* claimedVmMember(vmId, claim));
        }

        yield* remove(first);
        assert.deepEqual(yield* deletions, []);
        assert.equal(yield* claimedVmMember(vmId, undefined), second);
        assert.isUndefined(yield* claimedVmMember(vmId, first));
        // The access stays with the deleted thread's record, which stays deleted.
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-shared-access"),
          threadId: first,
          change: { network: { "registry.npmjs.org": false } },
        });
        const member = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(second);
        assert.isUndefined(member.vmAccess);
        assert.deepEqual((yield* withVmAccess(member)).vmAccess, {
          network: { "registry.npmjs.org": false },
        });
        assert.isNull(yield* orchestrator.getThreadShell(first));

        yield* remove(second);
        assert.lengthOf(yield* deletions, 1);
        yield* create(ThreadId.make("vm-shared-late"), { vmId }).pipe(Effect.flip);
      }),
    );

    it.effect("a task's new VM starts with its parent's access, and goes with the parent", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const vm = yield* FakeVmRuntime;
        const claude = {
          instanceId: ProviderInstanceId.make("claude_test"),
          model: "claude-haiku-4-5",
        };
        const first = ThreadId.make("vm-task-first");
        const parent = ThreadId.make("vm-task-parent");
        const raises = yield* VmTaskRaises;
        yield* raises.update(VmId.make(first), () => ({ running: "unlimited" }));
        for (const threadId of [first, parent]) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`${threadId}:create`),
            createdBy: "user",
            creationSource: "web",
            threadId,
            projectId: ProjectId.make("vm-task-project"),
            title: "VM thread",
            modelSelection: claude,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: "t3/vm-task",
            worktreePath: null,
            isolation: "vm",
            ...(threadId === first ? {} : { vmId: VmId.make(first) }),
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-task-access"),
          threadId: first,
          change: {
            network: { "registry.npmjs.org": false },
            mcpServers: { notes: false },
            // For this VM only: its agent can't pass on what the user handed over.
            handedOver: { [ThreadId.make("vm-task-handed-over")]: true },
          },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("vm-task-message"),
          threadId: parent,
          messageId: MessageId.make("vm-task-message"),
          text: "Delegate it.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* orchestrator.getThreadProjection(parent)).runs[0]!;
        const delegate = (name: string) =>
          orchestrator.dispatch({
            type: "delegated_task.request",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`vm-task-delegate:${name}`),
            parentThreadId: parent,
            parentRunId: run.id,
            parentNodeId: run.rootNodeId!,
            task: "Build it.",
            modelSelection: claude,
            runtimeMode: "full-access",
            interactionMode: "default",
            ownVmBranch: `f10/${name}`,
          });
        yield* delegate("build-it");
        const { subagents } = yield* orchestrator.getThreadProjection(parent);
        const child = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(
          subagents[0]!.childThreadId!,
        );
        assert.isUndefined(child.vmId);
        assert.equal(child.isolation, "vm");
        assert.equal(child.branch, "f10/build-it");
        assert.deepEqual(child.vmAccess, { network: { "registry.npmjs.org": false } });
        assert.deepEqual(child.toolOverrides, { mcpServers: { notes: false } });
        const tree = yield* vmTreeOf(VmId.make(child.id));
        assert.equal(tree.root, VmId.make(first));
        assert.deepEqual(
          Array.from(tree.threads.keys()).toSorted(),
          [first, parent, child.id].toSorted(),
        );

        // A task that has copied the access when it is taken away doesn't keep it.
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const sink = yield* EventSink.EventSinkV2;
        const { withDeletionLock } = executor;
        const { commitCommand } = sink;
        const copied = yield* Deferred.make<void>();
        const waits = yield* Deferred.make<void>();
        const commits = yield* Deferred.make<void>();
        const commitSpy = vi
          .spyOn(sink, "commitCommand")
          .mockImplementation((input) =>
            input.commandType === "delegated_task.request"
              ? Deferred.succeed(copied, undefined).pipe(
                  Effect.andThen(Deferred.await(commits)),
                  Effect.andThen(commitCommand(input)),
                )
              : commitCommand(input),
          );
        const observeLock: typeof withDeletionLock = (effect) =>
          Deferred.isDone(copied).pipe(
            Effect.andThen((late) => (late ? Deferred.succeed(waits, undefined) : Effect.void)),
            Effect.andThen(withDeletionLock(effect)),
          );
        const lockSpy = vi.spyOn(executor, "withDeletionLock").mockImplementation(observeLock);
        yield* Effect.gen(function* () {
          const task = yield* delegate("while-narrowed").pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.await(copied);
          const narrowed = yield* orchestrator
            .dispatch({
              type: "thread.vm-access.update",
              commandId: CommandId.make("vm-task-narrow"),
              threadId: first,
              change: { forge: "off" },
            })
            .pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.raceFirst(Deferred.await(waits), Fiber.await(narrowed));
          yield* Deferred.succeed(commits, undefined);
          yield* Fiber.join(task);
          yield* Fiber.join(narrowed);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              commitSpy.mockRestore();
              lockSpy.mockRestore();
            }),
          ),
        );
        const started = (yield* orchestrator.getThreadProjection(parent)).subagents.map(
          ({ childThreadId }) => childThreadId!,
        );
        assert.lengthOf(started, 2);
        for (const id of started) {
          const task = yield* (yield* ProjectionStore.ProjectionStoreV2).getThread(id);
          assert.equal(task.vmAccess?.forge, "off");
        }

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("vm-task-delete"),
          threadId: parent,
        });
        yield* worker.drain();
        assert.deepEqual(
          (yield* vm.calls).filter(
            ({ type, vmId }) =>
              type === "delete" && [first, child.id].some((id) => VmId.make(id) === vmId),
          ),
          [{ type: "delete", vmId: VmId.make(child.id) }],
        );
        // What the user raised is the whole tree's, so it goes with the last thread of it.
        assert.deepEqual(yield* raises.get(VmId.make(first)), { running: "unlimited" });
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("vm-task-delete-first"),
          threadId: first,
        });
        yield* worker.drain();
        assert.deepEqual(yield* raises.get(VmId.make(first)), {});
      }),
    );

    /** A VM, one made for a task of another thread in it, since deleted, and one made for its task. */
    const startVms = Effect.fnUntraced(function* (name: string, vmAccess: VmAccessOverrides) {
      const now = yield* DateTime.now;
      const id = (suffix: string) => ThreadId.make(`${name}-${suffix}`);
      const vmThread = (
        thread: ThreadId,
        maker: ThreadId | null,
        fields: Parameters<typeof makeThread>[2],
      ) =>
        makeThread(thread, now, {
          projectId: ProjectId.make(`${name}-project`),
          creationSource: "mcp",
          isolation: "vm",
          lineage: {
            parentThreadId: maker,
            relationshipToParent: maker === null ? null : "subagent",
            rootThreadId: id("first"),
          },
          ...fields,
        });
      const threads = [
        vmThread(id("first"), null, { vmAccess }),
        vmThread(id("member"), id("first"), { vmId: VmId.make(id("first")) }),
        vmThread(id("task"), id("member"), { vmAccess, deletedAt: now }),
        vmThread(id("nested"), id("task"), { vmAccess }),
      ];
      yield* (yield* EventSink.EventSinkV2).write({
        events: threads.map((thread) => threadCreatedEvent(`${thread.id}-created`, thread, now)),
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      return {
        first: id("first"),
        nested: id("nested"),
        accessOf: (thread: ThreadId) =>
          Effect.map(projections.getThread(thread), ({ vmAccess, toolOverrides }) => ({
            ...vmAccess,
            ...toolOverrides,
          })),
      };
    });

    it.effect("what a VM loses, every VM started from it loses, and nobody gains", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const network = { "a.test": true, "b.test": true };
        const { first, nested, accessOf } = yield* startVms("vm-below", { network });
        const update = (step: string, threadId: ThreadId, change: VmAccessChange) =>
          orchestrator.dispatch({
            type: "thread.vm-access.update",
            commandId: CommandId.make(`vm-below:${step}`),
            threadId,
            change,
          });

        yield* update("extra", nested, { network: { "extra.test": true } });
        yield* update("narrow", first, { network: { "a.test": false }, forge: "off" });
        const narrowed = {
          forge: "off" as const,
          network: { "a.test": false, "b.test": true, "extra.test": true },
        };
        assert.deepEqual(yield* accessOf(nested), narrowed);

        yield* update("widen", first, { network: { "a.test": true, "c.test": true }, forge: null });
        assert.deepEqual(yield* accessOf(nested), narrowed);

        // The user gives it back to that one, and it goes only when it is taken again.
        yield* update("again", nested, { network: { "a.test": true } });
        yield* update("other", first, { network: { "c.test": false } });
        assert.isTrue((yield* accessOf(nested)).network?.["a.test"]);
        yield* update("follow", first, { reset: true });
        assert.deepEqual((yield* accessOf(nested)).network, {
          "a.test": false,
          "b.test": false,
          "extra.test": true,
        });
      }),
    );

    it.effect("a VM with as many entries as it may have doesn't hold up what another loses", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const entries = Array.from({ length: 199 }, (_, index) => `host-${index}.test`);
        const { first, nested, accessOf } = yield* startVms("vm-full", {
          network: { "a.wide.test": true },
        });
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-full:fill"),
          threadId: nested,
          change: {
            network: {
              "a.wide.test": null,
              "*.wide.test": true,
              ...Object.fromEntries(entries.map((entry) => [entry, true])),
            },
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-full:narrow"),
          threadId: first,
          change: { network: { "a.wide.test": false } },
        });
        assert.isFalse((yield* accessOf(first)).network?.["a.wide.test"]);
        assert.isFalse((yield* accessOf(nested)).network?.["a.wide.test"]);
      }),
    );

    /** A server's `VmTaskAccess` over the harness's threads, with settings of its own. */
    const layerTaskAccess = (
      settings: Layer.Layer<ServerSettings.ServerSettingsService, ServerSettingsError>,
      dispatch: Orchestrator.OrchestratorV2["Service"]["dispatch"],
    ) =>
      VmTaskAccess.layer.pipe(
        Layer.provideMerge(settings),
        Layer.provide(
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            dispatch,
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        ),
      );
    const catchUp = Effect.flatMap(VmTaskAccess.VmTaskAccess, ({ changing }) =>
      changing(Effect.void),
    );

    it.effect("what the settings take from a VM goes from those below, also after a crash", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { first, nested, accessOf } = yield* startVms("vm-settings", {
          network: { "a.test": true },
          readableProjects: { [ProjectId.make("vm-settings-shared")]: true },
        });
        // It follows its project again, which gives the same: nothing is lost yet.
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-settings:follow"),
          threadId: first,
          change: { network: { "a.test": null } },
        });
        // The orchestrator's own settings don't have the host, so that took it. Give it back.
        yield* orchestrator.dispatch({
          type: "thread.vm-access.update",
          commandId: CommandId.make("vm-settings:give"),
          threadId: nested,
          change: { network: { "a.test": true } },
        });
        const settings = (allowlist: ReadonlyArray<string>) =>
          ServerSettings.layerTest({
            projectSettingsOverrides: {
              [ProjectId.make("vm-settings-project")]: { vmNetworkAllowlist: allowlist },
            },
          });
        const server = (allowlist: ReadonlyArray<string>, dies = false) =>
          catchUp.pipe(
            Effect.provide(
              layerTaskAccess(settings(allowlist), (command) =>
                dies ? Effect.die("the server died") : orchestrator.dispatch(command),
              ),
            ),
          );
        // What a server gets from a settings file it can't read.
        const unreadable = Layer.effect(
          ServerSettings.ServerSettingsService,
          Effect.map(ServerSettings.ServerSettingsService, (service) => ({
            ...service,
            getTrustedSettings: Effect.succeedNone,
          })),
        ).pipe(Layer.provide(settings([])));
        yield* Effect.gen(function* () {
          yield* server(["a.test"]);
          assert.isTrue((yield* accessOf(nested)).network?.["a.test"]);
          yield* catchUp.pipe(Effect.provide(layerTaskAccess(unreadable, orchestrator.dispatch)));
          yield* server(["a.test"]);
          assert.isTrue((yield* accessOf(nested)).network?.["a.test"]);
          yield* server([], true);
          assert.isTrue((yield* accessOf(nested)).network?.["a.test"]);
          yield* server([]);
          assert.deepEqual(yield* accessOf(nested), {
            network: { "a.test": false },
            readableProjects: { [ProjectId.make("vm-settings-shared")]: true },
          });
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));
      }),
    );

    it.effect("one VM that can't lose its access keeps no other from it, nor a user's change", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const vms = [yield* startVms("vm-fails-one", {}), yield* startVms("vm-fails-two", {})];
        for (const { first, nested } of vms) {
          for (const [threadId, forge] of [
            [first, null],
            [nested, "read"],
          ] as const) {
            yield* orchestrator.dispatch({
              type: "thread.vm-access.update",
              commandId: CommandId.make(`${threadId}:forge`),
              threadId,
              change: { forge },
            });
          }
        }
        const lost = Effect.map(
          Effect.forEach(vms, ({ nested, accessOf }) => accessOf(nested)),
          (all) => all.filter(({ forge }) => forge === "off").length,
        );
        const narrowed: Array<string> = [];
        const server = (forge: "read" | "off", works: number) =>
          Effect.flatMap(VmTaskAccess.VmTaskAccess, ({ changing }) =>
            changing(Effect.succeed("changed")),
          ).pipe(
            Effect.provide(
              layerTaskAccess(ServerSettings.layerTest({ vmForgeAccess: forge }), (command) => {
                if (!("threadId" in command)) return Effect.die("no thread");
                if (!narrowed.includes(command.threadId)) narrowed.push(command.threadId);
                return narrowed.indexOf(command.threadId) < 2 - works
                  ? Effect.die("this one fails")
                  : orchestrator.dispatch(command);
              }),
            ),
          );
        yield* Effect.gen(function* () {
          yield* server("read", 2);
          assert.equal(yield* server("off", 1), "changed");
          assert.equal(yield* lost, 1);
          // Not taken as done: the next time it is that one's turn again.
          yield* server("off", 2);
          assert.equal(yield* lost, 2);
        }).pipe(Effect.provide(SqlitePersistence.layerMemory));
      }),
    );

    it.effect(
      "a loss that the user's change and the settings' cause together is still a loss",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { first, nested, accessOf } = yield* startVms("vm-race", { forge: "read" });
          yield* Effect.gen(function* () {
            const { changing } = yield* VmTaskAccess.VmTaskAccess;
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* catchUp;
            const settingsChange = yield* changing(
              Effect.gen(function* () {
                yield* settings.updateSettings({ vmForgeAccess: "off" });
                const caughtUp = yield* Effect.forkChild(catchUp);
                // Enough for it to be done, if it doesn't wait.
                for (let turn = 0; turn < 200; turn += 1) yield* Effect.yieldNow;
                // The orchestrator doesn't know yet that the settings took it.
                yield* orchestrator.dispatch({
                  type: "thread.vm-access.update",
                  commandId: CommandId.make("vm-race:follow"),
                  threadId: first,
                  change: { forge: null },
                });
                return caughtUp;
              }),
            );
            yield* Fiber.join(settingsChange);
            assert.equal((yield* accessOf(nested)).forge, "off");
          }).pipe(
            Effect.provide(
              layerTaskAccess(
                ServerSettings.layerTest({ vmForgeAccess: "read" }),
                orchestrator.dispatch,
              ).pipe(Layer.provide(SqlitePersistence.layerMemory)),
            ),
          );
        }),
    );

    it.effect("archiving a VM thread stops its VM unless it is unarchived first", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const vm = yield* FakeVmRuntime;
        const vmThreadId = ThreadId.make("vm-archive-thread");
        const unarchivedThreadId = ThreadId.make("vm-archive-unarchived-thread");
        const hostThreadId = ThreadId.make("vm-archive-host-thread");
        const threadIds = [vmThreadId, unarchivedThreadId, hostThreadId];
        for (const threadId of threadIds) {
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`vm-archive-create:${threadId}`),
            createdBy: "user",
            creationSource: "web",
            threadId,
            projectId: ProjectId.make("vm-archive-project"),
            title: "Archived thread",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: `t3/${threadId}`,
            worktreePath: null,
            ...(threadId === hostThreadId ? {} : { isolation: "vm" as const }),
          });
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`vm-archive:${threadId}`),
            threadId,
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make("vm-unarchive"),
          threadId: unarchivedThreadId,
        });
        yield* worker.drain();

        const calls = (yield* vm.calls).filter((call) =>
          threadIds.includes(ThreadId.make(call.vmId)),
        );
        assert.deepEqual(calls, [{ type: "stop", vmId: VmId.make(vmThreadId) }]);
      }),
    );
  },
);
