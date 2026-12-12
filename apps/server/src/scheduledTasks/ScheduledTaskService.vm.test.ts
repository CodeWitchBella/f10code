import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import { SandboxMode } from "../sandboxMode.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect.each([
  {
    name: "a VM worktree",
    workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
  },
  { name: "a VM on the project checkout", workspaceStrategy: { type: "root", isolation: "vm" } },
  {
    name: "a worktree that Worktree means VM runs in a VM",
    workspaceStrategy: { type: "worktree", baseRef: "main" },
  },
  {
    name: "a host thread bound on a sandboxed server",
    workspaceStrategy: { type: "root" },
    boundHostThread: true,
  },
] as const)("never runs the gate script of $name on the host", (testCase) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
    const gateRuns = yield* Ref.make(0);
    const layer = ScheduledTaskService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          NodeCrypto.layer,
          Scheduler.layer,
          ManagedPolicy.layerTest(),
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Effect.die("unused launch"),
            isNonGitProject: () => Effect.succeed(false),
            resolveWorkspaceIsolation: ({ workspaceStrategy }) =>
              Effect.succeed(
                workspaceStrategy.type === "worktree"
                  ? { ...workspaceStrategy, isolation: "vm" }
                  : workspaceStrategy,
              ),
          }),
          Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
            namedProjectsRoot: "/projects",
            isScratchProject: () => Effect.succeed(false),
          }),
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) =>
              Effect.succeed({
                id: threadId,
                projectId: "project-vm-gate",
                deletedAt: null,
                archivedAt: null,
              } as never),
            getThreadRecords: () => Effect.succeed({ runs: [], providerThreads: [] } as never),
          }),
          Layer.succeed(SandboxMode, "boundHostThread" in testCase),
          Layer.mock(SecretRequests.SecretRequests)({}),
          Layer.mock(ProcessRunner.ProcessRunner)({
            run: () =>
              Ref.update(gateRuns, (count) => count + 1).pipe(
                Effect.as({ code: 0, timedOut: false } as never),
              ),
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { task } = yield* service.upsert(
        yield* decodeInput({
          title: "Sandboxed review",
          prompt: "Review the open pull requests.",
          enabled: true,
          projectId: "project-vm-gate",
          workspaceStrategy: testCase.workspaceStrategy,
          ...("boundHostThread" in testCase ? { threadId: "thread-host" } : {}),
          modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          gateScript: "./scripts/gate.sh",
          schedule: { type: "interval", everyMs: 60_000 },
        }),
      );
      const skipped = yield* Effect.forkChild(
        service.subscribeList().pipe(
          Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== task.nextRunAt),
          Stream.runHead,
        ),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("66 seconds");
      yield* Fiber.join(skipped);
      expect(yield* Ref.get(gateRuns)).toBe(0);
      expect((yield* service.list()).tasks[0]?.lastRunError).toContain("VM");
    }).pipe(Effect.provide(layer));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
