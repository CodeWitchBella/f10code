/**
 * What an agent in a VM may delegate within it. Any process in the guest can call the tools during a
 * run, so the server counts, from the stored tasks: how many run at once, how deep, how often.
 */
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2AppThread,
  ThreadId,
  threadVmId,
  VM_WORKTREES_PATH,
  VmId,
  vmThreadFolder,
} from "@t3tools/contracts";
import { formatGeneratedBranchName, sanitizeBranchFragment } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VmBranches } from "./VmBranches.ts";
import { decodeGuestText, runGuestCommand } from "./guestCommand.ts";
import { vmMembers } from "./VmMembers.ts";
import { vmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

/**
 * One Claude needs a few hundred MiB, and what it builds and tests needs more, so each task that
 * runs beside the first thread wants a GiB of the VM's memory.
 */
const MIB_PER_RUNNING_TASK = 1024;
const MAX_RUNNING_TASKS = 8;
/** A task's own tasks may not delegate further. */
const MAX_DEPTH = 2;
/** Tasks and follow-ups started in one VM. */
const MAX_LAUNCHES = 30;
const LAUNCH_WINDOW = Duration.hours(1);

const maxRunningTasks = (memoryMib: number) =>
  Math.min(MAX_RUNNING_TASKS, Math.max(1, Math.floor(memoryMib / MIB_PER_RUNNING_TASK) - 1));

const BRANCHES_MAX_BYTES = 4 * 1024 * 1024;
const COMMAND_TIMEOUT = Duration.seconds(30);
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

// The folder's commit, the newest one of it that is on the remote ("-" for none), and the VM's
// branches.
const READ_FOLDER_SCRIPT = `head=$(git rev-parse --verify --quiet 'HEAD^{commit}') || exit 3
echo "$head"
if [ "$(git rev-list --count "$head" --not --remotes=origin)" = 0 ]; then
  echo "$head"
else
  base=$(git rev-list --first-parent --boundary "$head" --not --remotes=origin | sed -n 's/^-//p' | head -n 1)
  echo "\${base:--}"
fi
git for-each-ref --format='%(refname:strip=2)' refs/heads
`;

export class VmDelegationRefusedError extends Schema.TaggedError<VmDelegationRefusedError>()(
  "VmDelegationRefusedError",
  {
    reason: Schema.Literals(["running", "depth", "rate", "no-commit", "no-branch", "unavailable"]),
    limit: Schema.optionalKey(Schema.Int),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "running":
        return `Not started: ${this.limit} delegated tasks already run in this VM, the most its memory is meant for. Do the work here, stop a task of yours with task_cancel, or end your turn: a finished task of yours wakes you, and you can start this one then.`;
      case "depth":
        return "Not started: this task was itself delegated by a delegated task, and those can't delegate further. Do the work here.";
      case "rate":
        return `Not started: ${this.limit} tasks were started in this VM within the last hour, the most allowed. Do the work here, or tell the user.`;
      case "no-commit":
        return "Not started: a worktree starts from your last commit, and your folder has none. Commit first, or use isolation 'shared'.";
      case "no-branch":
        return `Not started: the task's branch can't be made. ${this.detail ?? ""}`.trim();
      case "unavailable":
        return "Not started: the VM didn't answer. Try again.";
    }
  }
}

export interface VmTaskWorktree {
  readonly path: string;
  readonly branch: string;
}

export class VmDelegation extends Context.Reference<{
  /**
   * Runs `start` when the VM may have another running task. One at a time per VM, so that two
   * calls can't both take the last place.
   */
  readonly admit: <A, E, R>(
    thread: OrchestrationV2AppThread,
    what: "task" | "follow-up",
    start: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | VmDelegationRefusedError, R>;
  /**
   * A branch from the last commit in the thread's folder, and the folder for its worktree, which
   * the new thread's first turn makes. Call it within `admit`.
   */
  readonly startWorktree: (
    thread: OrchestrationV2AppThread,
    name: string,
  ) => Effect.Effect<VmTaskWorktree, VmDelegationRefusedError>;
}>("t3/vm/VmDelegation", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const unavailable = Effect.fail(new VmDelegationRefusedError({ reason: "unavailable" }));
    return { admit: () => unavailable, startWorktree: () => unavailable };
  },
}) {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const workspace = yield* VmThreadWorkspace;
  const branches = yield* VmBranches;
  const vmLocks = yield* KeyedLock.make<VmId>();

  const unavailable = (cause: unknown) =>
    new VmDelegationRefusedError({ reason: "unavailable", cause });
  const members = (vmId: VmId) =>
    vmMembers(vmId).pipe(Effect.provideService(ProjectionStore.ProjectionStoreV2, projections));

  /** How many delegations lead to the thread within its VM. */
  const depthOf = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    const seen = new Set<ThreadId>();
    let current: OrchestrationV2AppThread | null = thread;
    while (
      current !== null &&
      current.lineage.relationshipToParent === "subagent" &&
      current.lineage.parentThreadId !== null &&
      current.vmId !== undefined &&
      !seen.has(current.id)
    ) {
      seen.add(current.id);
      current = yield* projections.findThread(current.lineage.parentThreadId);
    }
    return seen.size;
  });

  const check = Effect.fn("VmDelegation.check")(function* (
    thread: OrchestrationV2AppThread,
    what: "task" | "follow-up",
  ) {
    if (what === "task" && (yield* depthOf(thread)) >= MAX_DEPTH) {
      return yield* new VmDelegationRefusedError({ reason: "depth" });
    }
    const tasks = (yield* Effect.forEach(yield* members(threadVmId(thread)), ({ id }) =>
      projections.getThreadRecords(id, ["subagents"]),
    )).flatMap(({ subagents }) => subagents.filter(({ origin }) => origin === "app_owned"));
    const { vm } = yield* settings.getSettings;
    const limit = maxRunningTasks(vm.memoryMib);
    if (tasks.filter(({ status }) => isOrchestrationV2WorkActive(status)).length >= limit) {
      return yield* new VmDelegationRefusedError({ reason: "running", limit });
    }
    const since = (yield* Clock.currentTimeMillis) - Duration.toMillis(LAUNCH_WINDOW);
    const recent = tasks.filter(
      ({ startedAt }) => startedAt !== null && DateTime.toEpochMillis(startedAt) > since,
    );
    if (recent.length >= MAX_LAUNCHES) {
      return yield* new VmDelegationRefusedError({ reason: "rate", limit: MAX_LAUNCHES });
    }
  });

  const readFolder = Effect.fn("VmDelegation.readFolder")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    const handle = yield* workspace.prepare(vmThreadPlace(thread));
    const result = Option.getOrUndefined(
      yield* runGuestCommand(handle, {
        command: ["/bin/sh", "-c", READ_FOLDER_SCRIPT],
        cwd: vmThreadFolder(thread),
        maxOutputBytes: BRANCHES_MAX_BYTES,
        timeout: COMMAND_TIMEOUT,
      }),
    );
    if (result?.exitCode === 3) return yield* new VmDelegationRefusedError({ reason: "no-commit" });
    if (result === undefined || result.exitCode !== 0) return yield* unavailable(result?.stderr);
    const [head = "", base = "", ...names] = decodeGuestText(result.stdout).split("\n");
    if (!OID.test(head)) return yield* unavailable("The VM named no commit.");
    return {
      handle,
      head,
      base: OID.test(base) ? base : undefined,
      names: names.filter(Boolean),
    };
  });

  const startWorktree = Effect.fn("VmDelegation.startWorktree")(
    function* (thread: OrchestrationV2AppThread, title: string) {
      // Titles often name files, whose slashes would nest the branch.
      const name = title.replaceAll("/", " ");
      const vmId = threadVmId(thread);
      const project = yield* projects.get(thread.projectId);
      if (Option.isNone(project)) return yield* unavailable("The project is gone.");
      const cwd = project.value.workspaceRoot;
      const { settings: projectSettings } = resolveProjectSettings(
        yield* settings.getSettings,
        thread.projectId,
      );
      const folder = yield* readFolder(thread);
      const others = yield* members(vmId);
      const start = (startPoint: string) =>
        branches.start({
          vmId,
          cwd,
          branch:
            projectSettings.branchNamingMode === "static"
              ? formatGeneratedBranchName(name, {
                  mode: "static",
                  prefix: projectSettings.branchNamePrefix,
                  instructions: "",
                })
              : sanitizeBranchFragment(name),
          startPoint,
          anyName: true,
          taken: [...folder.names, ...others.flatMap((member) => member.branch ?? [])],
        });
      // The start is only for a VM made anew, whose guest gets the branch from the host again: a
      // commit that is in this VM alone is lost with it, so the newest one on the remote has to do.
      const fallback = branches
        .defaultBranch(cwd)
        .pipe(
          Effect.flatMap((found) =>
            start(
              found === null
                ? "HEAD"
                : found.remote === null
                  ? found.branch
                  : `refs/remotes/${found.remote}/${found.branch}`,
            ),
          ),
        );
      const { branch } = yield* folder.base === undefined
        ? fallback
        : start(folder.base).pipe(Effect.catchTags({ VmBranchStartError: () => fallback }));
      const made = yield* folder.handle.exec({
        command: ["git", "branch", "--no-track", branch, folder.head],
      });
      if (made.exitCode !== 0) {
        return yield* new VmDelegationRefusedError({
          reason: "no-branch",
          detail: made.stderr.trim().slice(0, 500),
        });
      }
      const taken = new Set(others.map(vmThreadFolder));
      const slug = sanitizeBranchFragment(branch)
        .replaceAll(/[^A-Za-z0-9]+/gu, "-")
        .slice(0, 80);
      let path = `${VM_WORKTREES_PATH}/${slug}`;
      for (let suffix = 2; taken.has(path); suffix += 1) {
        path = `${VM_WORKTREES_PATH}/${slug}-${suffix}`;
      }
      return { path, branch };
    },
    Effect.catchTags({
      VmBranchStartError: (error) =>
        Effect.fail(new VmDelegationRefusedError({ reason: "no-branch", detail: error.message })),
    }),
    Effect.catchIf(
      (error) => error._tag !== "VmDelegationRefusedError",
      (cause) => Effect.fail(unavailable(cause)),
    ),
  );

  return VmDelegation.of({
    admit: Effect.fn("VmDelegation.admit")((thread, what, start) =>
      vmLocks.withLock(
        threadVmId(thread),
        check(thread, what).pipe(
          Effect.catchIf(
            (error) => error._tag !== "VmDelegationRefusedError",
            (cause) => Effect.fail(unavailable(cause)),
          ),
          Effect.andThen(start),
        ),
      ),
    ),
    startWorktree,
  });
});

export const layer = Layer.effect(VmDelegation, make);
