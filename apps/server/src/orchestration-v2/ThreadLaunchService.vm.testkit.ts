import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerProvider,
  ThreadId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import {
  type HarnessOptions,
  launchInput,
  makeHarness,
  preparationSettled,
  project,
  projectId,
  scheduledTaskInput,
} from "./ThreadLaunchService.test.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// A copy of the upstream file's value: this module evaluates before that file's constants exist.
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const vmStrategy = { type: "worktree", baseRef: "main", isolation: "vm" } as const;
const vmProvider = {
  instanceId: modelSelection.instanceId,
  supportsVmIsolation: true,
} as ServerProvider;
const vmHarness = (options: HarnessOptions = {}) =>
  makeHarness({ vm: { available: true }, providers: [vmProvider], ...options });

it.effect(
  "launches a VM thread on a new branch in the project's repository, with no checkout",
  () => {
    const harness = vmHarness();
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:vm",
          thread: "thread:launch:vm",
          message: "Fix the flaky test",
          workspace: { ...vmStrategy, startFromOrigin: true },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);

      assert.equal(projection.runs[0]?.status, "starting");
      assert.deepEqual(projection.runs[0]?.workspacePreparation, {
        ...vmStrategy,
        startFromOrigin: true,
      });
      const created = harness.createBranch.mock.calls[0]?.[0];
      assert.deepInclude(created, { cwd: project.workspaceRoot, startPoint: "remote-main-sha" });
      assert.deepEqual(harness.renameBranch.mock.calls[0]?.[0], {
        cwd: project.workspaceRoot,
        oldBranch: created!.branch,
        newBranch: "generated-branch",
      });
      assert.deepInclude(projection.thread, {
        isolation: "vm",
        branch: "generated-branch",
        worktreePath: null,
      });
      assert.equal(harness.createWorktree.mock.calls.length, 0);
      assert.equal(harness.runSetup.mock.calls.length, 0);
      assert.isNull(yield* tracker.get(launched.threadId));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "launches a VM thread on the project folder's checkout, keeping its branch's name",
  () => {
    // A temporary-looking name: a new VM's branch would be renamed, the user's must not be.
    const harness = vmHarness({ git: { currentBranch: () => Effect.succeed("t3code/0a1b2c3d") } });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:vm-checkout",
          thread: "thread:launch:vm-checkout",
          message: "Fix the flaky test",
          workspace: { type: "root", isolation: "vm" },
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);

      assert.deepInclude(projection.thread, {
        isolation: "vm",
        branch: "t3code/0a1b2c3d",
        worktreePath: null,
      });
      assert.equal(harness.createBranch.mock.calls.length, 0);
      assert.equal(harness.renameBranch.mock.calls.length, 0);
      assert.equal(harness.createWorktree.mock.calls.length, 0);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "launches a VM thread right after the server starts, once the provider is checked",
  () => {
    const harness = vmHarness({
      providers: [{ instanceId: modelSelection.instanceId } as ServerProvider],
      firstCheck: vmProvider,
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "command:launch:vm-first-check",
          thread: "thread:launch:vm-first-check",
          message: "Fix the flaky test",
          workspace: vmStrategy,
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);
      assert.equal(projection.thread.isolation, "vm");
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  {
    name: "the server cannot run VMs",
    options: { vm: { available: false, reason: "kvm-unavailable" } },
    workspace: vmStrategy,
    message: "VM threads need KVM, and /dev/kvm is not available on this server.",
  },
  {
    name: "a sandboxed server has no host VM broker",
    options: {
      vm: {
        available: false,
        reason: "flatpak-sandbox",
        broker: { problem: "missing", detail: "No socket.", fixCommand: "install-broker" },
      },
    },
    workspace: vmStrategy,
    message:
      "VM threads are not available on this server (flatpak-sandbox). No socket. Run `install-broker` in a terminal on the host, outside F10 Code.",
  },
  {
    name: "the project is not a Git repository",
    options: { isGitRepository: () => Effect.succeed(false) },
    workspace: vmStrategy,
    message: 'Project "Project" is not a Git repository, so it cannot start a VM thread.',
  },
  {
    name: "Git cannot use the project's repository",
    options: {
      isGitRepository: () =>
        Effect.fail(
          new VcsProcessExitError({
            operation: "GitVcsDriver.probeWorkTree",
            command: "git rev-parse",
            cwd: project.workspaceRoot,
            exitCode: 0,
            detail: "The repository's core.worktree points outside this folder.",
          }),
        ),
    },
    workspace: vmStrategy,
    message:
      'Git cannot use the repository of project "Project", so it cannot start a VM thread. Check the repository\'s Git configuration, such as a core.worktree that points outside the project folder.',
  },
  {
    name: "the project folder has no branch checked out",
    options: {},
    workspace: { type: "root", isolation: "vm" },
    message:
      'The folder of project "Project" has no branch checked out, so a VM can\'t work on its checkout. Switch the folder to a branch, or start a new VM.',
  },
  {
    name: "the provider cannot run in a VM",
    options: { providers: [] },
    workspace: vmStrategy,
    message: 'Provider instance "codex" cannot run VM threads. Choose one that can.',
  },
  {
    name: "Claude is not set up",
    options: {
      providers: [
        {
          instanceId: modelSelection.instanceId,
          driver: "claudeAgent",
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          message: "Claude Code CLI is not installed.",
        } as ServerProvider,
      ],
    },
    workspace: vmStrategy,
    message:
      'Provider instance "codex" is not ready (Claude Code CLI is not installed.), so it cannot start a VM thread. Set it up in Settings → Providers first.',
  },
  {
    name: "a provider that can never run in a VM is not set up either",
    options: {
      providers: [
        {
          instanceId: modelSelection.instanceId,
          driver: "codex",
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          message: "Codex CLI is not installed.",
        } as ServerProvider,
      ],
    },
    workspace: vmStrategy,
    message: 'Provider instance "codex" cannot run VM threads. Choose one that can.',
  },
  {
    name: "the thread has no project",
    options: {
      managedFolders: Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        isScratchProject: () => Effect.succeed(true),
        folderForThread: () => Effect.succeedNone,
      }),
    },
    workspace: vmStrategy,
    message:
      "A thread without a project cannot start a VM thread: a VM works on a project's Git repository. Start the thread in a project instead.",
  },
  {
    name: "worktree means VM and the worktree names repositories",
    options: {
      serverSettings: { vm: { ...DEFAULT_SERVER_SETTINGS.vm, worktreeMeansVm: true } },
    },
    workspace: { type: "worktree", baseRef: "main", repositories: [{ path: "/repo/api" }] },
    message: "A VM thread checks out the project's repository only; it takes no repositories.",
  },
] as const)("refuses a VM launch when $name, before creating anything", (testCase) => {
  const harness = vmHarness(testCase.options);
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const refused = yield* launches
      .launch(
        launchInput({
          command: "command:launch:vm-refused",
          thread: "thread:launch:vm-refused",
          message: "Isolate this",
          workspace: testCase.workspace,
        }),
      )
      .pipe(Effect.flip);

    assert.match(refused._tag, /^ThreadLaunchVm/u);
    assert.equal(refused.message, testCase.message);
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:launch:vm-refused")));
    assert.equal(harness.createBranch.mock.calls.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("with VM threads only on, a host launch is refused before creating anything", () => {
  const harness = vmHarness({
    serverSettings: { vm: { vmThreadsOnly: true, worktreeMeansVm: false } },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    for (const workspace of [
      { type: "root" },
      { type: "existing_worktree", worktreePath: "/repo/.t3/worktrees/old" },
    ] as const) {
      const refused = yield* launches
        .launch(
          launchInput({
            command: `command:launch:host-refused:${workspace.type}`,
            thread: "thread:launch:host-refused",
            message: "Run on the host",
            workspace,
          }),
        )
        .pipe(Effect.flip);
      assert.equal(refused._tag, "ThreadLaunchHostThreadRefusedError");
    }
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:launch:host-refused")));
    // It implies Worktree means VM.
    const { threadId } = yield* launches.launch(
      launchInput({
        command: "command:launch:host-refused:worktree",
        thread: "thread:launch:host-refused:worktree",
        message: "Isolate me",
        workspace: { type: "worktree", baseRef: "main" },
      }),
    );
    assert.equal((yield* preparationSettled(threadId)).thread.isolation, "vm");
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each(["a new thread", "an empty thread", "a scheduled task", "a retry"] as const)(
  "with worktree means VM on, a worktree launch for %s starts a VM thread",
  (entry) => {
    const harness = vmHarness({
      serverSettings: { vm: { ...DEFAULT_SERVER_SETTINGS.vm, worktreeMeansVm: true } },
    });
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    const worktree = { type: "worktree", baseRef: "main" } as const;
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const launch = (input: Partial<ThreadLaunch.ThreadLaunchInput>) =>
        launches.launch({
          ...launchInput({
            command: "command:launch:worktree-means-vm",
            thread: "thread:launch:worktree-means-vm",
            message: "Isolate me",
            workspace: worktree,
          }),
          ...input,
        });
      let threadId: ThreadId;
      if (entry === "a scheduled task") {
        const { task } = yield* tasks.upsert({
          ...scheduledTaskInput("scheduled-task:worktree-means-vm", projectId),
          workspaceStrategy: worktree,
        });
        assert.equal((yield* tasks.runNow({ id: task.id })).task.lastRunStatus, "succeeded");
        const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
        threadId = thread!.id;
      } else if (entry === "an empty thread") {
        const { initialMessage: _none, ...idle } = launchInput({
          command: "command:launch:worktree-means-vm",
          thread: "thread:launch:worktree-means-vm",
        });
        yield* launches.launch(idle);
        threadId = (yield* launch({
          commandId: CommandId.make("command:launch:worktree-means-vm:message"),
          reuseExistingThread: true,
        })).threadId;
      } else {
        threadId = (yield* launch({})).threadId;
      }
      if (entry === "a retry") {
        // The setting flips back; the accepted launch still prepares the VM it asked for.
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          vm: { worktreeMeansVm: false },
        });
        yield* launch({});
      }
      const projection = yield* preparationSettled(threadId);

      assert.equal(projection.thread.isolation, "vm");
      assert.equal(projection.thread.worktreePath, null);
      assert.deepEqual(projection.runs.at(-1)?.workspacePreparation, {
        ...worktree,
        isolation: "vm",
      });
      assert.equal(projection.runs.at(-1)?.status, "starting");
      assert.equal(harness.createBranch.mock.calls.length, 1);
      assert.equal(harness.createWorktree.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

it.effect(
  "with worktree means VM on, a client that chose its isolation keeps a host worktree",
  () => {
    const harness = vmHarness({
      serverSettings: { vm: { worktreeMeansVm: true, vmThreadsOnly: false } },
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const { threadId } = yield* launches.launch({
        ...launchInput({
          command: "command:launch:isolation-chosen",
          thread: "thread:launch:isolation-chosen",
          message: "Run on the host",
          workspace: { type: "worktree", baseRef: "main" },
        }),
        isolationChosen: true,
      });
      const projection = yield* preparationSettled(threadId);

      assert.isUndefined(projection.thread.isolation);
      assert.equal(harness.createWorktree.mock.calls.length, 1);
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect.each([
  { entry: "a new thread", workspace: { type: "root" } },
  { entry: "a new thread", workspace: { type: "worktree", baseRef: "main" } },
  { entry: "an empty thread", workspace: { type: "root" } },
  {
    entry: "a client that chose a host worktree",
    workspace: { type: "worktree", baseRef: "main" },
  },
  { entry: "a scheduled task", workspace: { type: "root" } },
  { entry: "a scheduled task", workspace: { type: "worktree", baseRef: "main" } },
] as const)(
  "in sandbox mode, a $workspace.type launch from $entry starts a VM thread, whatever the settings",
  ({ entry, workspace }) => {
    const harness = vmHarness({
      sandboxMode: true,
      serverSettings: { vm: { vmThreadsOnly: false, worktreeMeansVm: false } },
      git: { currentBranch: () => Effect.succeed("main") },
    });
    const layerScheduledTasks = ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          harness.layer,
          NodeCrypto.layer,
          Scheduler.layer,
          Layer.mock(SecretRequests.SecretRequests)({}),
          ManagedPolicy.layerTest(),
          Layer.mock(RemoteDelegation.RemoteDelegation)({}),
        ),
      ),
    );
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const tasks = yield* ScheduledTasks.ScheduledTaskService;
      const input = launchInput({
        command: "command:launch:sandbox",
        thread: "thread:launch:sandbox",
        message: "Isolate me",
        workspace,
      });
      let threadId: ThreadId;
      if (entry === "a scheduled task") {
        const { task } = yield* tasks.upsert({
          ...scheduledTaskInput("scheduled-task:sandbox", projectId),
          workspaceStrategy: workspace,
        });
        assert.equal((yield* tasks.runNow({ id: task.id })).task.lastRunStatus, "succeeded");
        const [thread] = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
        threadId = thread!.id;
      } else if (entry === "an empty thread") {
        const { initialMessage: _none, ...idle } = input;
        threadId = (yield* launches.launch(idle)).threadId;
        assert.equal((yield* threads.getThreadShell(threadId))?.isolation, "vm");
        threadId = (yield* launches.launch({
          ...input,
          commandId: CommandId.make("command:launch:sandbox:message"),
          reuseExistingThread: true,
        })).threadId;
      } else {
        threadId = (yield* launches.launch({
          ...input,
          ...(entry === "a client that chose a host worktree" ? { isolationChosen: true } : {}),
        })).threadId;
      }
      const projection = yield* preparationSettled(threadId);

      assert.equal(projection.thread.isolation, "vm");
      assert.equal(projection.thread.worktreePath, null);
      assert.deepEqual(projection.runs.at(-1)?.workspacePreparation, {
        ...workspace,
        isolation: "vm",
      });
      assert.equal(harness.createWorktree.mock.calls.length, 0);
    }).pipe(Effect.provide(Layer.mergeAll(harness.layer, layerScheduledTasks)));
  },
);

// Sandbox launches above go through thread.create with isolation "vm" and are let through.
it.effect("in sandbox mode, a client's own thread.create of a host thread is refused", () => {
  const harness = vmHarness({ sandboxMode: true });
  return Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const create = (thread: string) =>
      threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`command:create:${thread}`),
        threadId: ThreadId.make(thread),
        projectId,
        title: "Direct",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

    const refused = yield* create("thread:create:host").pipe(Effect.flip);
    assert.equal(refused._tag, "OrchestratorCommandRejectedError");
    assert.include(
      String((refused as { cause?: unknown }).cause),
      "creates no thread outside a VM",
    );
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:create:host")));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("in sandbox mode, a launch into an existing host worktree is refused, even empty", () => {
  const harness = vmHarness({
    sandboxMode: true,
    serverSettings: { vm: { vmThreadsOnly: false, worktreeMeansVm: false } },
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { initialMessage: _none, ...idle } = launchInput({
      command: "command:launch:sandbox-existing",
      thread: "thread:launch:sandbox-existing",
      workspace: { type: "existing_worktree", worktreePath: "/repo/.t3/worktrees/old" },
    });
    const refused = yield* launches.launch(idle).pipe(Effect.flip);

    assert.equal(refused._tag, "ThreadLaunchHostThreadRefusedError");
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:launch:sandbox-existing")));
  }).pipe(Effect.provide(harness.layer));
});
