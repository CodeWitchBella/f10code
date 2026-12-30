/**
 * The project's action on creation, run in a VM thread's guest before its agent works on a new disk.
 * It is part of a turn's start, not of the launch: the disk is made there, and after Delete VM by a
 * message that no launch goes with.
 */
import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import { VM_WORKSPACE_PATH, type VmId, vmThreadFolder } from "@t3tools/contracts/vm";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectScripts, setupProjectScript } from "@t3tools/shared/projectScripts";
import { VM_GUEST_HOME } from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ServerSettings from "../serverSettings.ts";
import { vmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

export class VmCreationActionFailedError extends Schema.TaggedError<VmCreationActionFailedError>()(
  "VmCreationActionFailedError",
  { action: Schema.String, exitCode: Schema.NullOr(Schema.Number) },
) {
  override get message(): string {
    return this.exitCode === null
      ? `${this.action} ended before it finished. Send a message to run it again.`
      : `${this.action} exited with code ${this.exitCode}. Send a message to run it again.`;
  }
}

const isFailedAction = Schema.is(VmCreationActionFailedError);

export class VmCreationActionCancelledError extends Schema.TaggedError<VmCreationActionCancelledError>()(
  "VmCreationActionCancelledError",
  { action: Schema.String },
) {
  override get message(): string {
    return `${this.action} was cancelled, so the agent didn't start. Send a message to run it again.`;
  }
}

export const makeVmCreationAction = Effect.fn("makeVmCreationAction")(function* () {
  const workspace = yield* VmThreadWorkspace;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const setupScripts = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const scope = yield* Effect.scope;
  // Threads that share the folder wait for an action that holds the first turn.
  const locks = yield* KeyedLock.make<VmId>();
  // VMs whose action still runs while the agent works.
  const inBackground = new Set<VmId>();

  const actionOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) return null;
    const project = yield* projects.getShell(thread.projectId);
    if (Option.isNone(project)) return null;
    return setupProjectScript(resolveProjectScripts(yield* settings.getSettings, project.value));
  });

  const run = Effect.fn("VmCreationAction.run")(function* (
    thread: OrchestrationV2AppThread,
    action: NonNullable<Effect.Success<ReturnType<typeof actionOf>>>,
  ) {
    const threadId = thread.id;
    const place = vmThreadPlace(thread);
    const { vmId } = place;

    const start = Effect.gen(function* () {
      const handle = yield* workspace.prepare(place);
      const skipped = tracker.stageStatus(threadId, "setup-script", "skipped");
      // Another thread in the folder ran it while this one waited.
      if (inBackground.has(vmId) || !(yield* workspace.setupPending(vmId))) return yield* skipped;
      yield* tracker.stageStatus(threadId, "setup-script", "running");
      const setup = yield* setupScripts.runForThread({
        threadId,
        projectId: thread.projectId,
        worktreePath: place.folder,
        observeCompletion: {
          onOutputLine: (line) => tracker.appendTail(threadId, "setup-script", line),
        },
      });
      if (setup.status !== "started" || setup.completion === undefined) return yield* skipped;
      const finished = setup.completion.pipe(
        Effect.tap(({ exitCode }) =>
          Effect.gen(function* () {
            yield* tracker.stageStatus(
              threadId,
              "setup-script",
              exitCode === 0 ? "done" : "failed",
              `exited with ${exitCode ?? "no exit code"}`,
            );
            // Without an exit code the server or the VM may have stopped, so the disk has half of it.
            if (exitCode === null || (exitCode !== 0 && !setup.async)) return;
            // The mark goes at once, and the guest's last files only a few seconds later.
            yield* handle.exec({ command: ["sync"], cwd: VM_GUEST_HOME }).pipe(Effect.ignore);
            yield* workspace.setupDone(vmId);
          }),
        ),
      );
      if (!setup.async) {
        const { exitCode } = yield* finished;
        if (exitCode !== 0) {
          return yield* new VmCreationActionFailedError({ action: action.name, exitCode });
        }
        return;
      }
      return yield* Effect.uninterruptibleMask((restore) => {
        inBackground.add(vmId);
        return restore(finished).pipe(
          Effect.ensuring(Effect.sync(() => inBackground.delete(vmId))),
          Effect.forkIn(scope),
        );
      });
    }).pipe((starting) => locks.withLock(vmId, starting));

    // Cancel interrupts a fiber of its own: a start whose own fiber is interrupted counts as cut off
    // by the server.
    const tracked = Effect.gen(function* () {
      yield* tracker.begin({
        threadId,
        branch: thread.branch,
        baseRef: null,
        stages: ["setup-script", "agent"],
        fiber: yield* Effect.fiber,
      });
      yield* tracker.update(threadId, (snapshot) => ({
        ...snapshot,
        setupScript: {
          name: action.name,
          command: action.command,
          terminalId: ProjectSetupScriptRunner.setupTerminalId(action),
        },
      }));
      const background = yield* start;
      yield* tracker.markUncancellable(threadId);
      yield* tracker.stageStatus(threadId, "agent", "done");
      return background;
    });
    const fiber = yield* Effect.forkChild(tracked);
    const exit = yield* Fiber.await(fiber).pipe(
      Effect.onInterrupt(() =>
        Fiber.interrupt(fiber).pipe(Effect.andThen(tracker.finish(threadId, "cancelled"))),
      ),
    );
    if (Exit.isSuccess(exit)) {
      const done = tracker.finish(threadId, "done");
      yield* exit.value
        ? Fiber.await(exit.value).pipe(Effect.andThen(done), Effect.forkIn(scope))
        : done;
      return;
    }
    if (Cause.hasInterruptsOnly(exit.cause)) {
      yield* tracker.finish(threadId, "cancelled");
      return yield* new VmCreationActionCancelledError({ action: action.name });
    }
    const failure = Cause.squash(exit.cause);
    // The action's own line has its exit code, and the turn's error says the rest.
    yield* tracker.finish(
      threadId,
      "failed",
      isFailedAction(failure) ? null : failure instanceof Error ? failure.message : String(failure),
    );
    return yield* Effect.failCause(exit.cause);
  });

  const worksOnNewDisk = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    // It runs in the VM's checkout. A thread with a worktree of its own there leaves it to the others.
    if (thread.isolation !== "vm" || vmThreadFolder(thread) !== VM_WORKSPACE_PATH) return false;
    const { vmId } = vmThreadPlace(thread);
    return !inBackground.has(vmId) && (yield* workspace.setupPending(vmId));
  });

  return {
    /** What a turn's start has to run first, if anything. */
    pending: Effect.fn("VmCreationAction.pending")(function* (thread: OrchestrationV2AppThread) {
      if (!(yield* worksOnNewDisk(thread))) return undefined;
      const action = yield* actionOf(thread);
      return action === null ? undefined : { action, run: run(thread, action) };
    }),
    /** A turn ran on the disk without an action, so one that is added later is for the next disk. */
    passedOver: Effect.fn("VmCreationAction.passedOver")(function* (
      thread: OrchestrationV2AppThread,
    ) {
      if (yield* worksOnNewDisk(thread)) yield* workspace.setupDone(vmThreadPlace(thread).vmId);
    }),
  };
});
