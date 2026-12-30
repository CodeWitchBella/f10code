/**
 * What the threads of a task and its parent leave for each other when each has a VM of its own: the
 * sender's files as they are, uncommitted ones included. The server has the sender's guest save them
 * as any guest may (`git push -o local-only`), under a name used once, and hands the commit to the
 * receiver's VM alone. Nothing reaches a remote, and nothing changes the receiver's files.
 */
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { threadVmId, type VmId } from "@t3tools/contracts/vm";
import { randomUuidV4 } from "@t3tools/provider-core/server/randomUuid";
import { VM_FILES_REFS, vmFilesRef, vmLocalOnlyRef } from "@t3tools/vm-firecracker/git-refs";
import { VM_GIT_REMOTE_URL } from "@t3tools/vm-firecracker/proxy";
import { vmGuestProxyEnv, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { runGuestCommand } from "./guestCommand.ts";
import { GUEST_GIT_ENV, STAGE_WORKSPACE_SCRIPT } from "./VmCheckpointStore.ts";
import { vmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

const SAVE_TIMEOUT = Duration.minutes(3);
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_CHANGES_BYTES = 64 * 1024;
const LISTED_CHANGES = 40;
const MAX_NAME_LENGTH = 200;
const NO_COMMIT_EXIT = 3;
// The guest's commits as they are, and no fetch from a remote for a file that a list doesn't need.
const HOST_ENV = { GIT_NO_REPLACE_OBJECTS: "1", GIT_NO_LAZY_FETCH: "1" };

// Always a commit on the last one, so the host can tell the two apart without asking the guest.
const SAVE_SCRIPT = `${STAGE_WORKSPACE_SCRIPT}
[ -n "$head" ] || exit ${NO_COMMIT_EXIT}
commit=$(git commit-tree "$tree" -p "$head" -m "Uncommitted files")
git -c core.hooksPath=/dev/null -c push.recurseSubmodules=no -c push.followTags=false \\
  push --quiet --no-verify -o local-only "$1" "$commit:refs/heads/$2" >&2
`;

export class VmTaskFilesError extends Schema.TaggedError<VmTaskFilesError>()("VmTaskFilesError", {
  reason: Schema.Literals(["no-commit", "refused", "timeout", "unavailable"]),
  projectId: ProjectId,
  detail: Schema.optionalKey(Schema.String),
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "no-commit":
        return "The folder's Git repository has no commit yet.";
      case "refused":
        return `Git could not save the VM's files. ${this.detail ?? ""}`.trim();
      case "timeout":
        return `Git didn't save the VM's files within ${Duration.toMinutes(SAVE_TIMEOUT)} minutes.`;
      case "unavailable":
        return "T3 Code could not take the files out of the VM.";
    }
  }
}

const isVmTaskFilesError = Schema.is(VmTaskFilesError);

/** A folder's last commit, and with uncommitted files a commit on it that has them. */
export interface VmFiles {
  readonly head: string;
  readonly changes: string | undefined;
}

export interface VmSentFiles {
  /** What the receiver fetches. */
  readonly ref: string;
  readonly uncommitted: boolean;
  /** Against what the receiver was sent last, or the files that the two started from. */
  readonly changed: ReadonlyArray<{ readonly status: string; readonly path: string }> | undefined;
  /** `changed` lacks some. */
  readonly cut: boolean;
}

type Sender = Pick<OrchestrationV2AppThread, "projectId"> & Parameters<typeof vmThreadPlace>[0];

export class VmTaskFiles extends Context.Reference<{
  /** Takes a thread's files out of its VM, which starts for it when it is stopped. */
  readonly take: (from: Sender) => Effect.Effect<VmFiles, VmTaskFilesError>;
  /** Records what a task's new VM starts from as known to both, for `send` to tell what changed. */
  readonly begin: (input: {
    readonly parent: Sender;
    readonly child: { readonly vmId: VmId; readonly branch: string };
    readonly files: VmFiles;
  }) => Effect.Effect<{ readonly undo: Effect.Effect<void> }, VmTaskFilesError>;
  /**
   * Leaves a thread's files for another VM, in place of what it left there last. None without a VM
   * to take them from, or when nothing changed. `undo` is for when the receiver isn't told.
   */
  readonly send: (input: {
    readonly from: Sender;
    readonly to: VmId;
  }) => Effect.Effect<
    Option.Option<VmSentFiles & { readonly undo: Effect.Effect<void> }>,
    VmTaskFilesError
  >;
}>("t3/vm/VmTaskFiles", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const unavailable = ({ projectId }: Pick<Sender, "projectId">) =>
      Effect.fail(new VmTaskFilesError({ reason: "unavailable", projectId }));
    return {
      take: unavailable,
      begin: ({ parent }) => unavailable(parent),
      send: ({ from }) => unavailable(from),
    };
  },
}) {}

/** The threads of two VMs that work together send files; those of one see each other's. */
export const sendsVmFiles = (
  thread: Pick<OrchestrationV2AppThread, "isolation" | "branch"> & Parameters<typeof threadVmId>[0],
  other: Pick<OrchestrationV2AppThread, "isolation"> & Parameters<typeof threadVmId>[0],
) =>
  thread.isolation === "vm" &&
  other.isolation === "vm" &&
  thread.branch !== null &&
  threadVmId(thread) !== threadVmId(other);

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Tells the receiver what changed for `whose` and how to get it. */
export const vmSentFilesNote = (
  { ref, uncommitted, changed, cut }: VmSentFiles,
  whose: string,
): string => {
  const listed = changed
    ?.slice(0, LISTED_CHANGES)
    // The names are the sender's guest's, so none may pass for a line of the note.
    .map(({ status, path }) => `${status} ${JSON.stringify(path.slice(0, MAX_NAME_LENGTH))}`)
    .join(", ");
  const more = cut || (changed?.length ?? 0) > LISTED_CHANGES ? ", and more" : "";
  const what = uncommitted
    ? "`FETCH_HEAD` is then the last commit there, with the uncommitted files on top as one more commit."
    : "`FETCH_HEAD` is then the last commit there.";
  return `Files changed in ${whose} VM, committed or not${listed === undefined || listed === "" ? "." : `: ${listed}${more}.`} Yours are as you left them. To get these: \`git fetch origin ${/^[\w./-]+$/u.test(ref) ? ref : quoted(ref)}\`. ${what}`;
};

const make = Effect.gen(function* () {
  const workspace = yield* VmThreadWorkspace;
  const runtime = yield* VmRuntime;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;

  const run = (cwd: string, args: ReadonlyArray<string>, options?: { readonly mayFail: true }) =>
    git.execute({
      operation: "VmTaskFiles.run",
      cwd,
      args,
      env: HOST_ENV,
      allowNonZeroExit: options?.mayFail === true,
    });
  const commitOf = (cwd: string, revision: string) =>
    run(cwd, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${revision}^{commit}`], {
      mayFail: true,
    }).pipe(Effect.map(({ stdout }) => stdout.trim() || undefined));
  const setRef = (cwd: string, ref: string, commit: string | undefined) =>
    run(cwd, commit === undefined ? ["update-ref", "-d", ref] : ["update-ref", ref, commit]).pipe(
      Effect.asVoid,
    );

  const workspaceRoot = Effect.fnUntraced(function* ({ projectId }: Sender) {
    const project = yield* projects.get(projectId);
    if (Option.isSome(project)) return project.value.workspaceRoot;
    return yield* new VmTaskFilesError({ reason: "unavailable", projectId });
  });

  const failingFor =
    ({ projectId }: Sender) =>
    <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isVmTaskFilesError(cause)
            ? cause
            : new VmTaskFilesError({ reason: "unavailable", projectId, cause }),
        ),
      );

  const takeFrom = Effect.fn("VmTaskFiles.takeFrom")(function* (cwd: string, from: Sender) {
    const { projectId } = from;
    const place = vmThreadPlace(from);
    const name = `t3-files-${yield* randomUuidV4}`;
    const saved = vmLocalOnlyRef(place.vmId, name);
    return yield* Effect.gen(function* () {
      const handle = yield* workspace.prepare(place);
      const result = yield* runGuestCommand(handle, {
        command: ["/bin/sh", "-c", SAVE_SCRIPT, "sh", VM_GIT_REMOTE_URL, name],
        cwd: place.folder,
        env: { ...vmGuestProxyEnv(place.threadId, place.vmId), ...GUEST_GIT_ENV },
        maxOutputBytes: MAX_OUTPUT_BYTES,
        timeout: SAVE_TIMEOUT,
      });
      if (Option.isNone(result)) {
        return yield* new VmTaskFilesError({ reason: "timeout", projectId });
      }
      const { exitCode, stderr } = result.value;
      if (exitCode === NO_COMMIT_EXIT) {
        return yield* new VmTaskFilesError({ reason: "no-commit", projectId });
      }
      // By the ref, never by what the guest prints: it could name a commit it was never served.
      const commit = exitCode === 0 ? yield* commitOf(cwd, saved) : undefined;
      const head = commit === undefined ? undefined : yield* commitOf(cwd, `${commit}^`);
      if (commit === undefined || head === undefined) {
        const detail = stderr.trim().slice(-500);
        return yield* new VmTaskFilesError({ reason: "refused", projectId, detail });
      }
      const trees = yield* run(cwd, ["rev-parse", `${head}^{tree}`, `${commit}^{tree}`]);
      const [before, after] = trees.stdout.split("\n");
      return { head, changes: before === after ? undefined : commit } satisfies VmFiles;
    }).pipe(Effect.ensuring(setRef(cwd, saved, undefined).pipe(Effect.ignoreCause({ log: true }))));
  });

  const changesSince = Effect.fnUntraced(function* (cwd: string, before: string, now: string) {
    const { stdout, exitCode } = yield* git.execute({
      operation: "VmTaskFiles.changesSince",
      cwd,
      args: ["diff-tree", "-r", "-z", "--no-renames", "--name-status", before, now],
      env: HOST_ENV,
      allowNonZeroExit: true,
      maxOutputBytes: MAX_CHANGES_BYTES,
      appendTruncationMarker: true,
      stopAtOutputLimit: true,
    });
    if (exitCode !== 0) return undefined;
    const fields = stdout.split("\0");
    const changed = Array.from({ length: Math.floor(fields.length / 2) }, (_, index) => ({
      status: fields[index * 2]!,
      path: fields[index * 2 + 1]!,
    }));
    return { changed, cut: Buffer.byteLength(stdout) >= MAX_CHANGES_BYTES };
  });

  return VmTaskFiles.of({
    take: Effect.fn("VmTaskFiles.take")(
      function* (from) {
        return yield* takeFrom(yield* workspaceRoot(from), from);
      },
      (effect, from) => effect.pipe(failingFor(from)),
    ),

    begin: Effect.fn("VmTaskFiles.begin")(
      function* ({ parent, child, files }) {
        const cwd = yield* workspaceRoot(parent);
        const refs = [
          ...(parent.branch === null ? [] : [vmFilesRef(child.vmId, parent.branch)]),
          vmFilesRef(threadVmId(parent), child.branch),
        ];
        const undo = Effect.forEach(refs, (ref) => setRef(cwd, ref, undefined), {
          discard: true,
        }).pipe(Effect.ignoreCause({ log: true }));
        yield* Effect.forEach(refs, (ref) => setRef(cwd, ref, files.changes ?? files.head), {
          discard: true,
        }).pipe(Effect.onError(() => undo));
        return { undo };
      },
      (effect, { parent }) => effect.pipe(failingFor(parent)),
    ),

    send: Effect.fn("VmTaskFiles.send")(
      function* ({ from, to }) {
        const { branch } = from;
        // Its VM was never made, or is deleted with all that was in it.
        const state = yield* Stream.runHead(runtime.state(threadVmId(from)));
        if (branch === null || Option.isNone(state) || state.value.status === "absent") {
          return Option.none();
        }
        const cwd = yield* workspaceRoot(from);
        const { head, changes } = yield* takeFrom(cwd, from);
        const commit = changes ?? head;
        const kept = vmFilesRef(to, branch);
        const before = yield* commitOf(cwd, kept);
        const since = before === undefined ? undefined : yield* changesSince(cwd, before, commit);
        if (since?.changed.length === 0) return Option.none();
        yield* setRef(cwd, kept, commit);
        return Option.some({
          ref: `${VM_FILES_REFS}/${branch}`,
          uncommitted: changes !== undefined,
          changed: since?.changed,
          cut: since?.cut === true,
          undo: setRef(cwd, kept, before).pipe(Effect.ignoreCause({ log: true })),
        });
      },
      (effect, { from }) => effect.pipe(failingFor(from)),
    ),
  });
});

export const layer = Layer.effect(VmTaskFiles, make);
