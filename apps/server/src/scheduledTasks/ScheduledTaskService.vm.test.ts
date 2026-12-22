import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { HostThreads } from "../hostThreads.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

it.effect(
  "never runs a stored gate script, refuses a new one, and saving the task removes it",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-11-01T08:00:00.000Z"));
      const gateRuns = yield* Ref.make(0);
      // Without it the script has no folder and never runs anyway.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO projection_projects ${sql.insert({
        project_id: "project-gate",
        title: "Gate",
        workspace_root: "/repo",
        scripts_json: "[]",
        created_at: "2026-10-01T00:00:00.000Z",
        updated_at: "2026-10-01T00:00:00.000Z",
        deleted_at: null,
      })}`;
      const layerFor = (hostThreads: boolean) =>
        ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              NodeCrypto.layer,
              Scheduler.layer,
              ManagedPolicy.layerTest(),
              Layer.succeed(HostThreads, hostThreads),
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                launch: () => Effect.die("unused launch"),
                isNonGitProject: () => Effect.succeed(false),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({}),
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
      const task = {
        title: "Review",
        prompt: "Review the open pull requests.",
        enabled: true,
        projectId: "project-gate",
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        schedule: { type: "interval", everyMs: 60_000 },
      } as const;
      const gated = yield* decodeInput({ ...task, gateScript: "./scripts/gate.sh" });
      // Saved while threads still ran on the host.
      const stored = yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        return (yield* service.upsert(gated)).task;
      }).pipe(Effect.provide(layerFor(true)));

      yield* Effect.gen(function* () {
        const service = yield* ScheduledTaskService.ScheduledTaskService;
        const skipped = yield* Effect.forkChild(
          service.subscribeList().pipe(
            Stream.filter(({ tasks }) => tasks[0]?.nextRunAt !== stored.nextRunAt),
            Stream.runHead,
          ),
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust("66 seconds");
        yield* Fiber.join(skipped);
        expect(yield* Ref.get(gateRuns)).toBe(0);
        expect((yield* service.list()).tasks[0]?.lastRunError).toContain("save it to remove");

        const refused = yield* service.upsert({ ...gated, id: stored.id }).pipe(Effect.flip);
        expect(refused.message).toContain("only in VMs");
        yield* service.upsert(yield* decodeInput({ ...task, id: stored.id }));
        expect((yield* service.list()).tasks[0]?.gateScript).toBeUndefined();
      }).pipe(Effect.provide(layerFor(false)));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("turns off a stored task bound to a host thread, and refuses turning it back on", () =>
  Effect.gen(function* () {
    const layerFor = (hostThreads: boolean) =>
      ScheduledTaskService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            NodeCrypto.layer,
            Scheduler.layer,
            ManagedPolicy.layerTest(),
            Layer.succeed(HostThreads, hostThreads),
            Layer.mock(ThreadLaunchService.ThreadLaunchService)({
              isNonGitProject: () => Effect.succeed(false),
            }),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  id: threadId,
                  projectId: "project-bound",
                  deletedAt: null,
                  archivedAt: null,
                  ...(threadId === "thread-vm" ? { isolation: "vm" } : {}),
                } as never),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
      );
    const sql = yield* SqlClient.SqlClient;
    for (const [threadId, payload] of [
      ["thread-host", "{}"],
      ["thread-vm", '{"isolation":"vm"}'],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
           interaction_mode, created_at, updated_at, payload_json)
        VALUES (${threadId}, 'project-bound', 'Bound', 'claudeAgent', 'claudeAgent', 'full-access',
          'default', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z', ${payload})
      `;
    }
    const inputFor = (threadId: string) =>
      decodeInput({
        title: threadId,
        prompt: "Review the open pull requests.",
        enabled: true,
        projectId: "project-bound",
        workspaceStrategy: { type: "root" },
        threadId,
        modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        schedule: { type: "interval", everyMs: 60_000 },
      });
    // Saved while threads still ran on the host.
    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      yield* service.upsert(yield* inputFor("thread-host"));
      yield* service.upsert(yield* inputFor("thread-vm"));
    }).pipe(Effect.provide(layerFor(true)));

    yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const { tasks } = yield* service.list();
      const host = tasks.find((task) => task.threadId === "thread-host")!;
      expect(host).toMatchObject({ enabled: false, nextRunAt: null, lastRunStatus: "failed" });
      expect(host.lastRunError).toContain("not a VM thread");
      expect(tasks.find((task) => task.threadId === "thread-vm")?.enabled).toBe(true);

      const enabled = yield* service.setEnabled({ id: host.id, enabled: true }).pipe(Effect.flip);
      expect(enabled.message).toContain("not a VM thread");
      const saved = yield* service.upsert(yield* inputFor("thread-host")).pipe(Effect.flip);
      expect(saved.message).toContain("not a VM thread");
    }).pipe(Effect.provide(layerFor(false)));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
