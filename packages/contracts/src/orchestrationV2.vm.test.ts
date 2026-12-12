import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  OrchestrationV2AppThreadJson,
  OrchestrationV2RunJson,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
} from "./orchestrationV2.ts";

const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");

describe("orchestration V2 contracts", () => {
  it("keeps VM threads readable by clients that predate them, and VM launches to one repository", () => {
    const [root, existingWorktree, worktree] = OrchestrationV2ThreadLaunchWorkspaceStrategy.members;
    const preVmStrategy = Schema.Union([
      root,
      existingWorktree,
      Schema.Struct(Struct.omit(worktree.fields, ["isolation"])),
    ]);
    const preVmRun = Schema.toCodecJson(
      OrchestrationV2RunJson.mapFields(
        Struct.assign({ workspacePreparation: Schema.optional(preVmStrategy) }),
      ),
    );
    const preVmThread = Schema.toCodecJson(
      OrchestrationV2AppThreadJson.mapFields(Struct.omit(["isolation"])),
    );
    const at = DateTime.formatIso(now);
    const vmLaunch = { type: "worktree", baseRef: "main", isolation: "vm" };
    const run = {
      id: "run-1",
      threadId: "thread-1",
      ordinal: 1,
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
      providerThreadId: null,
      userMessageId: "message-1",
      rootNodeId: null,
      activeAttemptId: null,
      status: "preparing",
      requestedAt: at,
      startedAt: null,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
      workspacePreparation: vmLaunch,
    };
    const thread = {
      createdBy: "user",
      creationSource: "mobile",
      id: "thread-1",
      projectId: "project-1",
      title: "Thread",
      providerInstanceId: "claudeAgent",
      modelSelection: { instanceId: "claudeAgent", model: "claude-haiku-4-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3code/vm-thread",
      worktreePath: null,
      isolation: "vm",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "thread-1" },
      forkedFrom: null,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      deletedAt: null,
    };
    const current = (schema: Schema.Codec<unknown, unknown>, value: unknown) =>
      Schema.encodeUnknownSync(schema)(Schema.decodeUnknownSync(schema)(value));

    const runForOldClient = current(Schema.toCodecJson(OrchestrationV2RunJson), run);
    expect(runForOldClient).toMatchObject({ workspacePreparation: vmLaunch });
    expect(Schema.decodeUnknownSync(preVmRun)(runForOldClient).workspacePreparation).toEqual({
      type: "worktree",
      baseRef: "main",
    });
    const threadForOldClient = current(Schema.toCodecJson(OrchestrationV2AppThreadJson), thread);
    expect(threadForOldClient).toMatchObject({ isolation: "vm" });
    expect(Schema.decodeUnknownSync(preVmThread)(threadForOldClient)).toMatchObject({
      id: "thread-1",
      branch: "t3code/vm-thread",
      worktreePath: null,
    });

    const decodeStrategy = Schema.decodeUnknownSync(OrchestrationV2ThreadLaunchWorkspaceStrategy);
    expect(() => decodeStrategy({ ...vmLaunch, repositories: [{ path: "/repo/server" }] })).toThrow(
      /takes no repositories/,
    );
    expect(decodeStrategy({ ...vmLaunch, repositories: [] })).toMatchObject(vmLaunch);
    expect(
      decodeStrategy({ type: "worktree", baseRef: "main", repositories: [{ path: "/repo/web" }] }),
    ).toMatchObject({ repositories: [{ path: "/repo/web" }] });
    expect(decodeStrategy({ type: "root", isolation: "vm" })).toEqual({
      type: "root",
      isolation: "vm",
    });
    // Stripped as an excess key, it would start a thread on the host instead of a VM.
    expect(() =>
      decodeStrategy({ type: "existing_worktree", worktreePath: "/wt", isolation: "vm" }),
    ).toThrow(/needs type "worktree"/);
  });
});
