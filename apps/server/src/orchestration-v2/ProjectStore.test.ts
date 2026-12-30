import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { EventId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { inspectHostGit } from "@t3tools/shared/hostGit";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectStore from "./ProjectStore.ts";

it.layer(ProjectStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)))(
  "ProjectStoreV2",
  (it) => {
    it.effect("keeps pin and archive times and tracked folders across later updates", () =>
      Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-organized");
        const at = "2026-03-24T00:00:00.000Z";
        const event = { aggregateKind: "project", aggregateId: projectId, occurredAt: at } as const;
        const meta = { commandId: null, causationEventId: null, correlationId: null, metadata: {} };
        const trackedFolders = [{ path: "/tmp/project-shared", name: "Shared" }];
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 1,
          eventId: EventId.make("event-organized-created"),
          type: "project.created",
          payload: {
            projectId,
            title: "Organized",
            workspaceRoot: "/tmp/project-organized",
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 2,
          eventId: EventId.make("event-organized-pinned"),
          type: "project.meta-updated",
          payload: { projectId, pinnedAt: at, archivedAt: at, trackedFolders, updatedAt: at },
        });
        yield* projects.apply({
          ...event,
          ...meta,
          sequence: 3,
          eventId: EventId.make("event-organized-renamed"),
          type: "project.meta-updated",
          payload: { projectId, title: "Renamed", updatedAt: at },
        });
        const project = Option.getOrNull(yield* projects.get(projectId));
        assert.strictEqual(project?.pinnedAt, at);
        assert.strictEqual(project?.archivedAt, at);
        assert.deepStrictEqual(project?.trackedFolders, trackedFolders);
      }),
    );

    it.effect("keeps Git from starting a program that belongs to one of the projects", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
        for (const name of ["one", "two", "three"]) {
          yield* fs.makeDirectory(`${root}/${name}/.git`, { recursive: true });
        }
        const useTool = (name: string) =>
          fs.writeFileString(
            `${root}/one/.git/config`,
            `[filter "x"]\nclean = ${root}/${name}/tool\n`,
          );
        yield* useTool("two");
        const refusal = Effect.promise(() =>
          inspectHostGit({ cwd: `${root}/one`, env: { HOME: root }, platform: "linux" }),
        ).pipe(Effect.map((inspection) => inspection.refusal?.reason));
        assert.strictEqual(yield* refusal, undefined);

        const projects = yield* ProjectStore.ProjectStoreV2;
        const projectId = ProjectId.make("project-with-tool");
        const at = "2026-03-24T00:00:00.000Z";
        yield* projects.apply({
          sequence: 1,
          eventId: EventId.make("event-with-tool"),
          aggregateKind: "project",
          aggregateId: projectId,
          occurredAt: at,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Two",
            workspaceRoot: `${root}/two`,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        assert.strictEqual(yield* refusal, "command-in-project");

        // One that is there already when the server starts.
        yield* useTool("three");
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE projection_projects SET workspace_root = ${`${root}/three`} WHERE project_id = ${projectId}`;
        assert.strictEqual(yield* refusal, undefined);
        yield* ProjectStore.make;
        assert.strictEqual(yield* refusal, "command-in-project");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect(
      "finds a Windows workspace root in any letter case, preferring the exact spelling",
      () =>
        Effect.gen(function* () {
          const projects = yield* ProjectStore.ProjectStoreV2;
          const at = "2026-03-24T00:00:00.000Z";
          const create = (id: string, workspaceRoot: string, sequence: number) =>
            projects.apply({
              sequence,
              eventId: EventId.make(`event-case-${id}`),
              aggregateKind: "project",
              aggregateId: ProjectId.make(id),
              occurredAt: at,
              commandId: null,
              causationEventId: null,
              correlationId: null,
              metadata: {},
              type: "project.created",
              payload: {
                projectId: ProjectId.make(id),
                title: id,
                workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: at,
                updatedAt: at,
              },
            });
          const owner = (workspaceRoot: string) =>
            projects
              .findActiveByWorkspaceRoot(workspaceRoot)
              .pipe(Effect.map((row) => Option.getOrNull(row)?.projectId ?? null));

          assert.strictEqual(yield* owner("C:\\Work\\Repo"), null);
          yield* create("case-drive", "C:\\Work\\Repo", 1);
          yield* create("case-unc", "\\\\server\\Share\\Repo", 2);
          yield* create("case-posix", "/tmp/Case-Repo", 3);
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive");
          assert.strictEqual(yield* owner("\\\\SERVER\\share\\repo"), "case-unc");
          assert.strictEqual(yield* owner("C:\\Work\\Other"), null);
          assert.strictEqual(yield* owner("/tmp/case-repo"), null);
          // Rows already stored in two spellings each keep their own exact match.
          yield* create("case-drive-lower", "c:\\work\\repo", 4);
          assert.strictEqual(yield* owner("c:\\work\\repo"), "case-drive-lower");
          assert.strictEqual(yield* owner("C:\\Work\\Repo"), "case-drive");
        }),
    );
  },
);
