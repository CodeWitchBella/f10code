// oxlint-disable effecttsgo/global-json-in-effect -- test cases, as in the *.test.ts files the tsconfig exempts.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import { VM_GUEST_PROXY_ENV } from "@t3tools/vm-firecracker/runtime";
import * as VmRuntimeFake from "@t3tools/vm-firecracker/testing";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect } from "vite-plus/test";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VmThreadWorkspace from "../vm/VmThreadWorkspace.ts";
import {
  layerThreadWorktreeRestore,
  makePrepareTerminalLaunch,
} from "../workspace/restoreMissingWorktree.ts";
import * as TerminalManager from "./Manager.ts";
import { createManager, layerProjectServices, openInput } from "./Manager.test.ts";

const layerRestore = layerThreadWorktreeRestore.pipe(
  Layer.provide(makeMcpTestBaseLayer({ prefix: "t3-vm-terminal-restore-" })),
);

it.layer(
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ProcessRunner.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  ),
  { excludeTestServices: true },
)("TerminalManager", (it) => {
  it.effect("opens a VM thread's terminal in its guest, with no host shell or environment", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, {
        env: { HOST_SECRET: "host-canary" },
        // Inspecting the host process table would call every PTY busy.
        subprocessInspector: () =>
          Effect.succeed({ hasRunningSubprocess: true, childCommand: "ssh", processIds: [] }),
      });
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const threadId = ThreadId.make("thread-vm");
      const prepareLaunch = yield* makePrepareTerminalLaunch(() =>
        Effect.succeed({
          id: threadId,
          projectId: ProjectId.make("project-1"),
          worktreePath: null,
          branch: "t3/vm",
          isolation: "vm" as const,
        }),
      );
      const launch = yield* prepareLaunch(
        openInput({
          threadId,
          env: { CLIENT_SECRET: "client-canary" },
          providerInstanceId: ProviderInstanceId.make("claude_work"),
        }),
      );
      const snapshot = yield* manager
        .open(launch.input)
        .pipe(Effect.provideService(TerminalManager.TerminalPtyOverride, launch.pty));

      assert.equal(snapshot.cwd, "/workspace");
      assert.deepEqual(ptyAdapter.spawnInputs, []);
      const calls = yield* fake.calls;
      // The guest is provisioned before the shell opens, so a fresh disk shows the clone.
      assert.deepEqual(
        calls.map((call) => call.type),
        ["ensure", "exec", "openPty"],
      );
      const pty = calls.at(-1);
      assert.deepInclude(pty, { cols: 100, rows: 24, cwd: "/workspace" });
      // The agent's way out, so allowlisted hosts answer in the terminal too.
      assert.deepEqual(pty?.type === "openPty" ? pty.env : "not a pty", {
        ...VM_GUEST_PROXY_ENV,
        T3CODE_PROJECT_ROOT: "/workspace",
        T3CODE_WORKTREE_PATH: "/workspace",
      });
      assert.notInclude(JSON.stringify(calls), "canary");

      yield* manager.resize({ threadId, terminalId: DEFAULT_TERMINAL_ID, cols: 120, rows: 40 });
      assert.deepEqual(fake.ptys[0]?.size, { cols: 120, rows: 40 });
      expect(yield* manager.hasActiveSubprocess({ threadId })).toBe(false);
      // The guest reports its shell's commands; the host's process table says nothing about them.
      fake.ptys[0]!.busy = true;
      expect(yield* manager.hasActiveSubprocess({ threadId })).toBe(true);

      let guestShellEnded = false;
      fake.ptys[0]?.process.onExit(() => {
        guestShellEnded = true;
      });
      yield* manager.closeIdle({ threadId });
      assert.isFalse(guestShellEnded);
      fake.ptys[0]!.busy = false;
      yield* manager.closeIdle({ threadId });
      assert.isTrue(guestShellEnded);
    }).pipe(
      Effect.provide(
        VmThreadWorkspace.layer.pipe(
          Layer.provideMerge(VmRuntimeFake.layer()),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-terminal-" })),
          Layer.merge(layerRestore),
        ),
      ),
    ),
  );

  it.effect("runs a VM thread's project actions in its guest, and makes no disk to settle it", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter, baseDir } = yield* createManager(5);
      const fake = yield* VmRuntimeFake.FakeVmRuntime;
      const threadId = ThreadId.make("thread-vm");
      const now = yield* DateTime.now;
      const services = yield* Layer.build(
        Layer.mergeAll(
          Layer.succeed(TerminalManager.TerminalManager, manager),
          ServerSettings.layerTest(),
          layerProjectServices.pipe(
            Layer.provide(GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer))),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
          ),
        ),
      );
      yield* Context.get(services, ProjectionStore.ProjectionStoreV2).apply(
        threadCreatedEvent(
          "created",
          makeThread(threadId, now, { isolation: "vm", branch: "t3/vm" }),
        ),
      );
      const runner = yield* ProjectSetupScriptRunner.make.pipe(Effect.provideContext(services));
      const run = (trigger: "setup" | "settle") =>
        runner.runForThread({
          threadId,
          // Never where it runs, whatever the caller says.
          worktreePath: "/repo/worktree",
          trigger,
          project: {
            id: ProjectId.make("project-1"),
            workspaceRoot: "/repo",
            scripts: [
              {
                id: "both",
                name: "Both",
                command: "vp i",
                icon: "configure",
                runOnWorktreeCreate: true,
                runOnSettle: true,
              },
            ],
          },
        });

      assert.equal((yield* run("settle")).status, "no-vm");
      assert.deepEqual(fake.ptys, []);
      assert.deepInclude(yield* run("setup"), { status: "started", cwd: "/workspace" });
      assert.deepInclude((yield* fake.calls).at(-1), { type: "openPty", cwd: "/workspace" });
      assert.deepEqual(ptyAdapter.spawnInputs, []);
    }).pipe(
      Effect.provide(
        VmThreadWorkspace.layer.pipe(
          Layer.provideMerge(VmRuntimeFake.layer()),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-terminal-" })),
        ),
      ),
    ),
  );

  it.effect("opens no host shell, only a VM thread's guest shell", () =>
    Effect.gen(function* () {
      const { manager, ptyAdapter } = yield* createManager(5, { hostThreads: false });
      const prepareLaunch = yield* makePrepareTerminalLaunch((threadId) =>
        Effect.succeed({
          id: threadId,
          projectId: ProjectId.make("project-1"),
          worktreePath: threadId === "thread-vm" ? null : "/repo/worktree",
          branch: "t3/vm",
          ...(threadId === "thread-vm" ? { isolation: "vm" as const } : {}),
        }),
      );

      const host = yield* manager.open(openInput({ threadId: ThreadId.make("thread-host") }));
      assert.equal(host.status, "error");
      assert.deepEqual(ptyAdapter.spawnInputs, []);

      const launch = yield* prepareLaunch(openInput({ threadId: ThreadId.make("thread-vm") }));
      const vm = yield* manager
        .open(launch.input)
        .pipe(Effect.provideService(TerminalManager.TerminalPtyOverride, launch.pty));
      assert.equal(vm.status, "running");
      assert.deepEqual(ptyAdapter.spawnInputs, []);
    }).pipe(
      Effect.provide(
        VmThreadWorkspace.layer.pipe(
          Layer.provideMerge(VmRuntimeFake.layer()),
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-terminal-" })),
          Layer.merge(layerRestore),
        ),
      ),
    ),
  );
});
