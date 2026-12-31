import { expect, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ScheduledTaskUpsertInput } from "@t3tools/contracts/scheduledTask";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
        makeScheduledTaskServiceLayer({
          sql,
          hostThreads,
          processRunner: {
            run: () =>
              Ref.update(gateRuns, (count) => count + 1).pipe(
                Effect.as({
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                }),
              ),
          },
        });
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
    const sql = yield* SqlClient.SqlClient;
    const layerFor = (hostThreads: boolean) => makeScheduledTaskServiceLayer({ sql, hostThreads });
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
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      for (const [threadId, isolation] of [
        [ThreadId.make("thread-host"), undefined],
        [ThreadId.make("thread-vm"), "vm"],
      ] as const) {
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`seed:${threadId}`),
              type: "thread.created",
              threadId,
              occurredAt: now,
              payload: makeThread(threadId, now, {
                projectId: ProjectId.make("project-bound"),
                ...(isolation === undefined ? {} : { isolation }),
              }),
            },
          ],
        });
      }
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

it.effect("keeps the access a task had while its agent has another, for a way back", () =>
  Effect.gen(function* () {
    const service = yield* ScheduledTaskService.ScheduledTaskService;
    const input = yield* decodeInput({
      title: "Review",
      prompt: "Review the open pull requests.",
      enabled: false,
      projectId: "project-access",
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: "codex", model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      schedule: { type: "interval", everyMs: 60_000 },
    });
    const { task } = yield* service.upsert({ ...input, chosenRuntimeMode: "approval-required" });
    // A save that doesn't know the field, such as an agent's.
    yield* service.upsert({ ...input, id: task.id, title: "Review again" });
    expect((yield* service.list()).tasks[0]).toMatchObject({
      title: "Review again",
      runtimeMode: "full-access",
      chosenRuntimeMode: "approval-required",
    });
    yield* service.upsert({ ...input, id: task.id, runtimeMode: "approval-required" });
    expect((yield* service.list()).tasks[0]?.chosenRuntimeMode).toBeUndefined();
  }).pipe(
    Effect.provide(
      Layer.unwrap(
        Effect.map(SqlClient.SqlClient, (sql) =>
          makeScheduledTaskServiceLayer({ sql, hostThreads: false }),
        ),
      ).pipe(Layer.provide(SqlitePersistence.layerMemory)),
    ),
  ),
);
