import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { GitCommandError } from "@t3tools/contracts/git";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { VcsProcessExitError } from "@t3tools/contracts/vcs";
import { type VmAvailability, VmId } from "@t3tools/contracts/vm";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { VmRuntime } from "@t3tools/vm-firecracker/runtime";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as VmAccess from "../vm/VmAccess.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { VmTaskAccess } from "../vm/VmTaskAccess.ts";
import * as VmTaskRaises from "../vm/VmTaskRaises.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { VmBranches } from "../vm/VmBranches.ts";
import { VmLocalChangesError } from "../vm/VmLocalChanges.ts";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;
const project = {
  id: projectId,
  title: "Project",
  workspaceRoot: "/repo",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: modelSelection,
  defaultThreadEnvMode: null,
  scripts: [],
  trackedFolders: [],
  pinnedAt: null,
  archivedAt: null,
  createdAt: "2026-06-20T00:00:00.000Z",
  updatedAt: "2026-06-20T00:00:00.000Z",
  deletedAt: null,
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};
const claudeAdapter: typeof codexAdapter = {
  ...codexAdapter,
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
};

type Git = GitWorkflow.GitWorkflowService["Service"];

interface HarnessOptions {
  readonly vm?: VmAvailability;
  readonly providers?: ReadonlyArray<ServerProvider>;
  /** The providers' snapshots are startup placeholders until a check returns this one. */
  readonly firstCheck?: ServerProvider;
  /** As every F10 server is; the rest ask for a VM on a server that also runs host threads. */
  readonly vmOnly?: boolean;
  readonly defaultBranch?: string;
  readonly isGitRepository?: CheckpointStore.CheckpointStore["Service"]["isGitRepository"];
  readonly scratch?: boolean;
  /** Whether the remote can be fetched now; it always can by default. */
  readonly online?: () => boolean;
  /** Whether the project folder has another commit than the user was shown. */
  readonly folderMoved?: () => boolean;
  readonly unclaimedFolders?: ReadonlyArray<string>;
}

/** The real launch over a repository whose Git writes are recorded instead of run. */
const makeHarness = (options: HarnessOptions = {}) => {
  type Branches = Context.Service.Shape<typeof VmBranches>;
  const startedBranches: Array<Parameters<Branches["start"]>[0]> = [];
  const renamedBranches: Array<Parameters<Branches["rename"]>[0]> = [];
  const folderCalls: Array<"captured" | "dropped" | "kept"> = [];
  const droppedFolders: Array<string> = [];
  const createdWorktrees: Array<Parameters<Git["createWorktree"]>[0]> = [];
  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const { firstCheck } = options;
  const providerInstances = {
    getInstance: (instanceId: ProviderInstanceId) => {
      const provider = options.providers?.find((candidate) => candidate.instanceId === instanceId);
      return Effect.succeed(
        provider === undefined
          ? undefined
          : ({
              snapshot: {
                getSnapshot: Effect.succeed(provider),
                ...(firstCheck === undefined
                  ? {}
                  : {
                      isAwaitingFirstCheck: Effect.succeed(true),
                      refresh: Effect.succeed(firstCheck),
                    }),
              },
            } as ProviderInstance),
      );
    },
  };
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-vm-launch-test-",
    name: "thread-launch-vm",
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter, claudeAdapter]),
    hostThreads: options.vmOnly !== true,
    providerInstances,
  });
  const overrides = Layer.mergeAll(
    Layer.succeed(VmRuntime, {
      ...VmRuntime.defaultValue(),
      availability: Effect.succeed(options.vm ?? { available: true }),
    }),
    Layer.succeed(VmBranches, {
      ...VmBranches.defaultValue(),
      defaultBranch: () =>
        Effect.succeed(
          options.defaultBranch === undefined
            ? null
            : { remote: "origin", branch: options.defaultBranch },
        ),
      find: ({ branch }) =>
        Effect.succeed({ remote: "remote", served: branch !== "unpushed", asked: true }),
      start: (input) =>
        Effect.sync(() => {
          startedBranches.push(input);
          return { branch: input.branch };
        }),
      captureFolder: () =>
        options.folderMoved?.() === true
          ? Effect.fail(new VmLocalChangesError({ reason: "moved" }))
          : Effect.sync(() => void folderCalls.push("captured")),
      dropFolder: ({ vmId }) =>
        Effect.sync(() => {
          folderCalls.push("dropped");
          droppedFolders.push(vmId);
        }),
      keepFolder: () => Effect.sync(() => void folderCalls.push("kept")),
      unclaimedFolders: Effect.succeed(
        (options.unclaimedFolders ?? []).map((id) => ({
          vmId: VmId.make(id),
          cwd: project.workspaceRoot,
        })),
      ),
      rename: (input) =>
        Effect.sync(() => {
          renamedBranches.push(input);
          return { branch: input.newBranch };
        }),
    }),
    Layer.effect(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      Effect.map(ProviderInstanceRegistry.ProviderInstanceRegistry, (service) =>
        ProviderInstanceRegistry.ProviderInstanceRegistry.of({ ...service, ...providerInstances }),
      ),
    ),
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.effect(
      CheckpointStore.CheckpointStore,
      Effect.map(CheckpointStore.CheckpointStore, (service) =>
        CheckpointStore.CheckpointStore.of({
          ...service,
          isGitRepository: options.isGitRepository ?? (() => Effect.succeed(true)),
        }),
      ),
    ),
    Layer.effect(
      GitWorkflow.GitWorkflowService,
      Effect.map(GitWorkflow.GitWorkflowService, (service) =>
        GitWorkflow.GitWorkflowService.of({
          ...service,
          repositoryRoot: () => Effect.succeed(project.workspaceRoot),
          fetchWorktreeBaseCommit: ({ cwd }) =>
            options.online?.() === false
              ? Effect.fail(
                  new GitCommandError({
                    operation: "GitVcsDriver.fetchWorktreeBaseCommit",
                    command: "git fetch",
                    cwd,
                    exitCode: 128,
                    detail: "Could not resolve host.",
                  }),
                )
              : Effect.succeed({ commitSha: "remote-main-sha", remoteRefName: "origin/main" }),
          hasCommit: () => Effect.succeed(false),
          currentBranch: () => Effect.die("a VM launch read the project folder's checkout"),
          resolveWorktreeBaseRemote: ({ refName }) =>
            Effect.succeed(
              /^[0-9a-f]{40}$/u.test(refName) ? null : { remoteName: "origin", branchName: "main" },
            ),
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
          remoteExists: () => Effect.succeed(true),
          remoteBranchExists: () => Effect.succeed(true),
          listLocalBranchNames: () => Effect.succeed([]),
          // A VM thread makes no branch in the user's repository.
          createRef: () => Effect.die("a VM launch made a branch"),
          prepareWorktreeCheckout: () => Effect.die("a VM launch prepared a host checkout"),
          renameBranch: () => Effect.die("a VM launch renamed a branch"),
          createWorktree: (input, ...rest) => {
            createdWorktrees.push(input);
            return service.createWorktree(input, ...rest);
          },
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName: () => Effect.succeed({ branch: "generated-branch" }),
        }),
      ),
    ),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          isScratchProject: () => Effect.succeed(options.scratch === true),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    startedBranches,
    folderCalls,
    renamedBranches,
    createdWorktrees,
    droppedFolders,
    setupCalls,
    layer: Layer.fresh(ScheduledTasks.layer).pipe(Layer.provideMerge(layerLaunch)),
  };
};

const launchInput = (input: {
  readonly command: string;
  readonly thread: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchWorkspaceStrategy;
}) => ({
  commandId: CommandId.make(input.command),
  threadId: ThreadId.make(input.thread),
  projectId,
  title: "New thread",
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  workspaceStrategy: input.workspace ?? { type: "root" as const },
  ...(input.message === undefined
    ? {}
    : {
        initialMessage: {
          messageId: MessageId.make(`${input.message}:id`),
          text: input.message,
          attachments: [],
        },
      }),
  createdBy: "user" as const,
  creationSource: "web" as const,
});

/** Settles once preparation releases the run, or fails it. */
const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter(
        (stored) =>
          stored.event.type === "run.updated" &&
          (stored.commandId?.endsWith(":release") === true ||
            stored.event.payload.status === "failed"),
      ),
      Stream.runHead,
    );
    return yield* threads.getThreadProjection(threadId);
  });

const vmStrategy = { type: "worktree", baseRef: "main", isolation: "vm" } as const;
const vmProvider = {
  instanceId: modelSelection.instanceId,
  supportsVmIsolation: true,
} as ServerProvider;
const vmHarness = (options: HarnessOptions = {}) =>
  makeHarness({ providers: [vmProvider], ...options });

it.effect(
  "launches a VM thread on a new branch from origin, with none in the project's repository",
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
          workspace: vmStrategy,
        }),
      );
      const projection = yield* preparationSettled(launched.threadId);

      assert.equal(projection.runs[0]?.status, "starting");
      assert.deepEqual(projection.runs[0]?.workspacePreparation, vmStrategy);
      const created = harness.startedBranches[0];
      assert.deepInclude(created, { cwd: project.workspaceRoot, startPoint: "remote-main-sha" });
      assert.deepEqual(harness.renamedBranches[0], {
        vmId: VmId.make(launched.threadId),
        cwd: project.workspaceRoot,
        oldBranch: created!.branch,
        newBranch: "generated-branch",
      });
      assert.deepInclude(projection.thread, {
        isolation: "vm",
        branch: "generated-branch",
        worktreePath: null,
      });
      assert.equal(harness.createdWorktrees.length, 0);
      assert.equal(harness.setupCalls.length, 0);
      assert.isNull(yield* tracker.get(launched.threadId));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "launches for several models at once start apart, and a refused one may be resent",
  () => {
    const claude = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-haiku-4-5",
    };
    const harness = vmHarness({
      providers: [
        { ...vmProvider, displayName: "Codex", supportedRuntimeModes: ["full-access"] },
        { ...vmProvider, instanceId: claude.instanceId },
      ],
    });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const sql = yield* SqlClient.SqlClient;
      const request = (name: string) =>
        launchInput({
          command: `command:${name}`,
          thread: `thread:${name}`,
          message: "Fix the flaky test",
          workspace: vmStrategy,
        });
      const codexInput = request("codex");
      const claudeInput = { ...request("claude"), modelSelection: claude };
      const refusedInput = { ...request("refused"), runtimeMode: "approval-required" as const };
      const [refused, ...started] = yield* Effect.all(
        [
          launches.launch(refusedInput).pipe(Effect.flip),
          launches.launch(codexInput),
          launches.launch(claudeInput),
        ],
        { concurrency: "unbounded" },
      );

      assert.equal(refused._tag, "RuntimePolicyVmModeError");
      for (const { threadId } of started) {
        const { thread, runs } = yield* preparationSettled(threadId);
        assert.equal(runs[0]?.status, "starting");
        assert.equal(thread.isolation, "vm");
      }
      assert.sameMembers(
        harness.startedBranches.map(({ vmId }) => vmId),
        started.map(({ threadId }) => VmId.make(threadId)),
      );

      assert.isTrue(yield* launches.madeNoThread(refusedInput));
      assert.isFalse(yield* launches.madeNoThread({ ...refusedInput, reuseExistingThread: true }));
      assert.isFalse(yield* launches.madeNoThread(codexInput));
      // The first attempt of a launch that was sent again could still be accepted.
      assert.isFalse(
        yield* launches.clientAttempt(refusedInput.commandId, launches.madeNoThread(refusedInput)),
      );
      yield* sql`DROP TABLE orchestration_command_receipts`;
      assert.isFalse(yield* launches.madeNoThread(refusedInput));
    }).pipe(Effect.provide(harness.layer));
  },
);

it.effect(
  "launches a VM thread on the default branch when none is chosen, keeping its name",
  () => {
    // A temporary-looking name: a new VM's branch would be renamed, the user's must not be.
    const harness = vmHarness({ defaultBranch: "t3code/0a1b2c3d" });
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
      assert.equal(harness.startedBranches.length, 0);
      assert.equal(harness.renamedBranches.length, 0);
      assert.equal(harness.createdWorktrees.length, 0);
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
    message:
      "This server can't run agents. VMs need KVM, and this server has no /dev/kvm. Turn on virtualization (Intel VT-x or AMD-V) in the firmware settings, or nested virtualization in a virtual machine.",
  },
  {
    name: "a sandboxed server has no host VM broker",
    options: {
      vm: {
        available: false,
        reason: "flatpak-sandbox",
        broker: { problem: "missing", detail: "No socket.", installBranch: "stable" },
      },
    },
    workspace: vmStrategy,
    message:
      "This server can't run agents. VMs start through the VM helper on the host, which can't be used. No socket. Settings → VM threads shows the command that fixes it.",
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
    name: "the project has no default branch",
    options: {},
    workspace: { type: "root", isolation: "vm" },
    message:
      'The repository of project "Project" has no default branch to start a VM thread from. Choose a branch.',
  },
  {
    name: "the branch isn't on origin",
    options: { defaultBranch: "unpushed" },
    workspace: { type: "root", isolation: "vm" },
    message:
      "Branch \"unpushed\" isn't on the project's Git remote, so a VM can't work on it. Push it first, or start a new branch.",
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
          driver: "cursor",
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          message: "Cursor CLI is not installed.",
        } as ServerProvider,
      ],
    },
    workspace: vmStrategy,
    message: 'Provider instance "codex" cannot run VM threads. Choose one that can.',
  },
  {
    name: "the thread has no project",
    options: { scratch: true },
    workspace: vmStrategy,
    message:
      "A thread without a project cannot start a VM thread: a VM works on a project's Git repository. Start the thread in a project instead.",
  },
  {
    name: "a plain worktree names repositories",
    options: { vmOnly: true },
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
    assert.equal(harness.startedBranches.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect.each([
  { entry: "a new thread", workspace: { type: "root" } },
  { entry: "a new thread", workspace: { type: "worktree", baseRef: "main" } },
  { entry: "an empty thread", workspace: { type: "root" } },
  { entry: "a scheduled task", workspace: { type: "root" } },
  { entry: "a scheduled task", workspace: { type: "worktree", baseRef: "main" } },
] as const)("a $workspace.type launch from $entry starts a VM thread", ({ entry, workspace }) => {
  const harness = vmHarness({
    vmOnly: true,
    defaultBranch: "main",
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const input = launchInput({
      command: "command:launch:vm-only",
      thread: "thread:launch:vm-only",
      message: "Isolate me",
      workspace,
    });
    let threadId: ThreadId;
    if (entry === "a scheduled task") {
      const { task } = yield* tasks.upsert({
        id: ScheduledTaskId.make("scheduled-task:vm-only"),
        title: "Daily summary",
        prompt: "Summarize the day.",
        enabled: false,
        schedule: { type: "interval", everyMs: 60_000 },
        projectId,
        threadId: null,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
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
        commandId: CommandId.make("command:launch:message"),
        reuseExistingThread: true,
      })).threadId;
    } else {
      threadId = (yield* launches.launch(input)).threadId;
    }
    const projection = yield* preparationSettled(threadId);

    assert.equal(projection.thread.isolation, "vm");
    assert.equal(projection.thread.worktreePath, null);
    assert.deepEqual(projection.runs.at(-1)?.workspacePreparation, {
      ...workspace,
      ...(workspace.type === "root" ? { branch: "main" } : {}),
      isolation: "vm",
    });
    assert.equal(harness.createdWorktrees.length, 0);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("only a person's launch brings the folder's changes, as they were shown, once", () => {
  let folderMoved = true;
  const harness = vmHarness({
    vmOnly: true,
    defaultBranch: "main",
    online: () => false,
    folderMoved: () => folderMoved,
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const head = "a".repeat(40);
    const input = {
      ...launchInput({
        command: "command:folder",
        thread: "thread:launch:folder",
        message: "Go on with this",
        workspace: { type: "worktree", baseRef: "main" },
      }),
      localChanges: { head, branch: "main", fingerprint: "shown" },
    };
    const refusal = (launch: ThreadLaunch.ThreadLaunchInput) =>
      launches.launch(launch).pipe(
        Effect.flip,
        Effect.map((error) => ("reason" in error ? error.reason : error)),
      );
    const { initialMessage } = input;
    for (const launch of [
      { ...input, createdBy: "agent" as const },
      {
        ...input,
        initialMessage: { ...initialMessage!, scheduledTaskId: ScheduledTaskId.make("task") },
      },
    ]) {
      assert.equal(yield* refusal(launch), "not-allowed");
    }
    assert.equal(yield* refusal(input), "moved");
    assert.isNull(yield* threads.getThreadShell(input.threadId));

    folderMoved = false;
    yield* launches.launch(input);
    // Offline, and with the folder's commit on no remote.
    yield* preparationSettled(input.threadId);
    assert.deepInclude(harness.startedBranches[0], { startPoint: head, fromFolder: true });
    folderMoved = true;
    yield* launches.launch(input);
    assert.deepEqual(harness.folderCalls, ["captured", "kept"]);

    // A client whose answer got lost sends the thread again under a new command, with or without them.
    folderMoved = false;
    const { localChanges: _localChanges, ...plain } = input;
    for (const [index, launch] of [input, plain].entries()) {
      const commandId = CommandId.make(`command:folder:again:${index}`);
      yield* launches.launch({ ...launch, commandId }).pipe(Effect.flip);
      assert.deepEqual(harness.folderCalls, ["captured", "kept"]);
    }
    // A refused launch leaves nothing of the user's files, though it has a receipt.
    yield* threads.dispatch({
      type: "thread.delete",
      commandId: CommandId.make("command:folder:delete"),
      threadId: input.threadId,
    });
    yield* launches
      .launch({ ...input, commandId: CommandId.make("command:folder:deleted") })
      .pipe(Effect.flip);
    assert.deepEqual(harness.folderCalls, ["captured", "kept", "captured", "dropped"]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("only one of two launches into an empty thread captures the folder", () => {
  const harness = vmHarness({
    vmOnly: true,
    defaultBranch: "main",
    unclaimedFolders: ["thread:launch:crashed"],
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const thread = "thread:launch:folder-reused";
    yield* launches.launch(launchInput({ command: "command:folder-idle", thread }));
    const launch = (command: string) =>
      launches
        .launch({
          ...launchInput({
            command,
            thread,
            message: "Go on with this",
            workspace: { type: "worktree", baseRef: "main" },
          }),
          reuseExistingThread: true,
          localChanges: { head: "a".repeat(40), branch: "main", fingerprint: "shown" },
        })
        .pipe(Effect.option);
    const launched = yield* Effect.all([launch("command:folder-a"), launch("command:folder-b")], {
      concurrency: "unbounded",
    });
    assert.equal(launched.filter(Option.isSome).length, 1);
    assert.equal(harness.folderCalls.filter((call) => call === "captured").length, 1);
    // One each: the first launch carried nothing, and a server that ended left the other.
    assert.deepEqual(harness.droppedFolders.toSorted(), ["thread:launch:crashed", thread]);
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a failed launch into an empty thread never leaves it on its old branch", () => {
  let online = false;
  const harness = vmHarness({ vmOnly: true, defaultBranch: "main", online: () => online });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const thread = "thread:launch:relaunch";
    const { threadId } = yield* launches.launch(launchInput({ command: "command:idle", thread }));
    yield* launches.launch({
      ...launchInput({
        command: "command:relaunch",
        thread,
        message: "On a new branch",
        workspace: { type: "worktree", baseRef: "main" },
      }),
      reuseExistingThread: true,
    });
    const failed = yield* preparationSettled(threadId);
    assert.equal(failed.runs[0]?.status, "failed");
    assert.isNull(failed.thread.branch);

    // A message sent now waits for the workspace instead of starting without one.
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("command:relaunch:plain"),
      threadId,
      messageId: MessageId.make("message:relaunch:plain"),
      text: "Go on",
      attachments: [],
      modelSelection,
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    assert.deepEqual(
      (yield* threads.getThreadProjection(threadId)).runs.map((run) => run.status),
      ["failed", "queued"],
    );

    online = true;
    yield* launches.retryPreparation({
      commandId: CommandId.make("command:relaunch:retry"),
      threadId,
      runId: failed.runs[0]!.id,
    });
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => stored.commandId === "command:relaunch:retry:release"),
      Stream.runHead,
    );
    assert.equal(harness.startedBranches.length, 1);
    assert.equal((yield* threads.getThreadShell(threadId))?.branch, "generated-branch");
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a launch into an empty thread puts it on the chosen branch at once", () => {
  const harness = vmHarness({ vmOnly: true, defaultBranch: "main" });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const thread = "thread:launch:relaunch-existing";
    const { threadId } = yield* launches.launch(launchInput({ command: "command:idle", thread }));
    yield* launches.launch({
      ...launchInput({
        command: "command:relaunch",
        thread,
        message: "On feature",
        workspace: { type: "root", branch: "feature" },
      }),
      reuseExistingThread: true,
    });
    const claim = yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => stored.commandId === "command:relaunch"),
      Stream.runHead,
    );
    const event = Option.getOrThrow(claim).event;
    assert.deepInclude(event.payload, { branch: "feature", isolation: "vm" });
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "an empty thread whose own new branch failed still works on a branch picked later",
  () => {
    const harness = vmHarness({ vmOnly: true, defaultBranch: "main", online: () => false });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const thread = "thread:launch:empty-new-branch";
      const { threadId } = yield* launches.launch(
        launchInput({
          command: "command:empty-new-branch",
          thread,
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      yield* launches.launch({
        ...launchInput({
          command: "command:relaunch",
          thread,
          message: "On feature",
          workspace: { type: "root", branch: "feature" },
        }),
        reuseExistingThread: true,
      });
      yield* preparationSettled(threadId);
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:relaunch:next"),
        threadId,
        messageId: MessageId.make("message:relaunch:next"),
        text: "Go on",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const { thread: current, runs } = yield* threads.getThreadProjection(threadId);
      assert.equal(current.branch, "feature");
      assert.equal(runs.length, 2);
    }).pipe(Effect.provide(harness.layer));
  },
);

// The launches above go through thread.create with isolation "vm" and are let through.
it.effect("a VM thread keeps the access its launch or task chose, until someone changes it", () => {
  const harness = vmHarness({ vmOnly: true, defaultBranch: "main" });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const tasks = yield* ScheduledTasks.ScheduledTaskService;
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ vmNetworkAllowlist: ["npm.example.com"] });
    const vmAccess = { network: { "npm.example.com": true, "api.example.com": true } };
    const networkOf = (threadId: ThreadId) =>
      Effect.map(VmAccess.view({ threadId }), ({ network }) =>
        network.filter(({ on }) => on).map(({ entry }) => entry),
      );

    const input = launchInput({ command: "launch:access", thread: "thread:access" });
    const { threadId } = yield* launches.launch({ ...input, vmAccess });
    const plain = yield* launches.launch(
      launchInput({ command: "launch:plain", thread: "thread:plain" }),
    );
    // As chosen, also where the settings agree now: they can widen later.
    assert.deepEqual((yield* threads.getThreadProjection(threadId)).thread.vmAccess, vmAccess);
    assert.deepEqual(yield* networkOf(threadId), ["npm.example.com", "api.example.com"]);
    assert.deepEqual(yield* networkOf(plain.threadId), ["npm.example.com"]);
    // An empty thread that a launch claims takes that launch's choice, not an earlier one.
    yield* launches.launch({
      ...input,
      commandId: CommandId.make("launch:claim"),
      reuseExistingThread: true,
      vmAccess: { network: { "npm.example.com": false } },
    });
    assert.deepEqual(yield* networkOf(threadId), []);

    const changed = yield* VmAccess.update({
      threadId,
      change: { reset: true, forge: "read" },
    });
    assert.deepEqual(changed.forge, {
      value: "read",
      inherited: "open-pull-requests",
      source: "thread",
    });
    assert.deepEqual((yield* threads.getThreadProjection(threadId)).thread.vmAccess, {
      forge: "read",
    });
    const host = makeThread(ThreadId.make("thread:host"), yield* DateTime.now);
    yield* (yield* ProjectionStore.ProjectionStoreV2).apply(threadCreatedEvent("host", host));
    for (const [change, reason] of [
      [{ handedOver: { [host.id]: true } }, "host-thread"],
      [{ readableProjects: { [ProjectId.make("gone")]: true } }, "unknown-project"],
      [{ mcpServers: { docs: true } }, "unknown-mcp-server"],
      [{ handedOver: { [ThreadId.make("gone")]: true } }, "unknown-thread"],
    ] as const) {
      const refused = yield* VmAccess.update({ threadId, change }).pipe(Effect.flip);
      assert.equal(refused.reason, reason);
    }

    // What ends the thread's MCP processes at once hears of its own changes, not only of settings'.
    yield* Effect.gen(function* () {
      const access = yield* VmAccess.VmAccess;
      yield* Effect.raceFirst(
        // Past the ones it starts with.
        access.changes.pipe(Stream.drop(2), Stream.runHead),
        Effect.forever(VmAccess.update({ threadId, change: { reset: true } })),
      );
      assert.deepEqual((yield* access.forThread(threadId))?.access.allowlist, ["npm.example.com"]);
    }).pipe(Effect.provide(VmAccess.layer));

    const task = {
      id: ScheduledTaskId.make("scheduled-task:access"),
      title: "Daily summary",
      prompt: "Summarize the day.",
      enabled: false,
      schedule: { type: "interval" as const, everyMs: 60_000 },
      projectId,
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      workspaceStrategy: { type: "root" as const },
    };
    yield* tasks.upsert({ ...task, vmAccess });
    yield* settings.updateSettings({ vmNetworkAllowlist: ["npm.example.com", "new.example.com"] });
    // A save by a client that doesn't know of access keeps it.
    assert.deepEqual((yield* tasks.upsert(task)).task.vmAccess, vmAccess);
    yield* tasks.runNow({ id: task.id });
    const started = (yield* threads.listProjectThreads({
      projectId,
      includeSubagents: false,
    })).find(({ id }) => id !== threadId && id !== plain.threadId);
    assert.deepEqual((yield* threads.getThreadProjection(started!.id)).thread.vmAccess, vmAccess);
    assert.deepEqual(yield* networkOf(started!.id), [
      "npm.example.com",
      "new.example.com",
      "api.example.com",
    ]);
    const moved = yield* tasks.upsert({ ...task, projectId: ProjectId.make("elsewhere") });
    assert.isUndefined(moved.task.vmAccess);
  }).pipe(
    Effect.provideService(VmTaskAccess, VmTaskAccess.of({ changing: (change) => change })),
    Effect.provide(
      Layer.merge(
        harness.layer,
        VmTaskRaises.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
    ),
  );
});

it.effect("a client's own thread.create of a host thread is refused", () => {
  const harness = vmHarness({ vmOnly: true });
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
    assert.include(String((refused as { cause?: unknown }).cause), "runs agents only in VMs");
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:create:host")));
  }).pipe(Effect.provide(harness.layer));
});

it.effect("a launch into an existing host worktree is refused, even empty", () => {
  const harness = vmHarness({
    vmOnly: true,
  });
  return Effect.gen(function* () {
    const launches = yield* ThreadLaunch.ThreadLaunchService;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { initialMessage: _none, ...idle } = launchInput({
      command: "command:launch:existing",
      thread: "thread:launch:existing",
      workspace: { type: "existing_worktree", worktreePath: "/repo/.t3/worktrees/old" },
    });
    const refused = yield* launches.launch(idle).pipe(Effect.flip);

    assert.equal(refused._tag, "ThreadLaunchHostThreadRefusedError");
    assert.isNull(yield* threads.getThreadShell(ThreadId.make("thread:launch:existing")));
  }).pipe(Effect.provide(harness.layer));
});

it.effect(
  "keeps a person's VM or worktree request in a plain folder for the launch to refuse",
  () =>
    Effect.gen(function* () {
      const worktree = { type: "worktree", baseRef: "HEAD" } as const;
      const resolved = (
        options: HarnessOptions,
        workspaceStrategy: typeof worktree & { readonly isolation?: "vm" },
      ) =>
        ThreadLaunch.ThreadLaunchService.use((launches) =>
          launches.resolveClientWorkspaceStrategy({ projectId, workspaceStrategy }),
        ).pipe(
          Effect.provide(
            vmHarness({ isGitRepository: () => Effect.succeed(false), ...options }).layer,
          ),
        );
      const vm = { ...worktree, isolation: "vm" } as const;
      assert.deepEqual(yield* resolved({}, vm), vm);
      // Where every launch is a VM's, so is a plain worktree.
      assert.deepEqual(yield* resolved({ vmOnly: true }, worktree), worktree);
    }),
);
