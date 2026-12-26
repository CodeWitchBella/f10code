/**
 * A VM thread's guest, made ready for whoever works in it: an agent or a terminal. A fresh data
 * disk gets the thread's branch checked out over its project layer and the host user's git
 * identity, and the transcript mirror goes back into a guest without transcripts, so Claude can
 * resume after its disk was deleted.
 */
import { ThreadId, VmId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  VM_GUEST_HOME,
  type VmError,
  type VmHandle,
  VmRuntime,
  VmUnavailableError,
  vmGuestProxyEnv,
  vmMirrorDirectory,
} from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";

const GUEST_CLAUDE_DIR = `${VM_GUEST_HOME}/.claude`;

export class VmThreadNoBranchError extends Schema.TaggedError<VmThreadNoBranchError>()(
  "VmThreadNoBranchError",
  { threadId: ThreadId },
) {
  override get message(): string {
    return "This VM thread has no branch to clone into its VM yet. If the thread is still starting, try again in a moment; otherwise start a new VM thread.";
  }
}

export class VmThreadCloneError extends Schema.TaggedError<VmThreadCloneError>()(
  "VmThreadCloneError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "T3 Code could not get the thread's branch into its VM. Check that the branch is on the project's Git remote, then try again. A branch that is only in the project's repository on this computer has to be pushed there first, unless the project has no remote. With several remotes, one must be named origin.";
  }
}

/** Files not yet on the disk when a VM is cut off come back empty, Git's own among them. */
export class VmThreadCheckoutError extends Schema.TaggedError<VmThreadCheckoutError>()(
  "VmThreadCheckoutError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "The Git repository in this thread's VM is damaged or gone, which can happen when the server or the computer stops suddenly. Open a terminal in the thread to copy out files you still need, then choose Delete VM. The next message starts a new VM from the thread's branch as it was last pushed.";
  }
}

/** A terminal made the disk on the empty thread's earlier branch, and work there is in the way. */
export class VmThreadUncommittedError extends Schema.TaggedError<VmThreadUncommittedError>()(
  "VmThreadUncommittedError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "This thread's VM has changes that aren't committed, and switching to the thread's branch would overwrite them. They're still there. Open a terminal in the thread, commit or stash them, then try again.";
  }
}

export class VmThreadTranscriptsError extends Schema.TaggedError<VmThreadTranscriptsError>()(
  "VmThreadTranscriptsError",
  { threadId: ThreadId, cause: Schema.Defect() },
) {
  override get message(): string {
    return "T3 Code could not copy this thread's Claude history into its VM. Try again.";
  }
}

export type VmThreadPrepareError =
  | VmThreadNoBranchError
  | VmThreadCloneError
  | VmThreadCheckoutError
  | VmThreadUncommittedError
  | VmThreadTranscriptsError;

// A fresh disk shows its layer's detached checkout: fetch what changed since the layer was built
// and check out the thread's branch from where the git route says it starts, which is a hidden ref
// when the branch isn't on the remote yet. Plain `git push` then has to name the branch itself.
const UNCOMMITTED_EXIT = 3;
const NO_REPOSITORY_EXIT = 4;
// Only a launch into an empty thread changes its branch, so `t3.branch` naming another one means a
// terminal made this disk before that launch. A switch made in the guest leaves `t3.branch` alone.
const PROVISION_SCRIPT = [
  "set -e",
  "cd /workspace",
  // Even a fresh disk has its layer's.
  `git rev-parse --git-dir >/dev/null || exit ${NO_REPOSITORY_EXIT}`,
  "take_branch() {",
  '  if ! refusal=$(LC_ALL=C git checkout --quiet "$@" 2>&1); then',
  `    printf '%s\\n' "$refusal" >&2`,
  '    case "$refusal" in',
  `      *"overwritten by checkout"*|*"lose untracked files"*|*"resolve your current index"*) exit ${UNCOMMITTED_EXIT} ;;`,
  "    esac",
  "    exit 1",
  "  fi",
  "}",
  "provisioned=$(git config --get t3.branch || true)",
  "found=$provisioned",
  // A thread in another's VM shares its folder, so it takes the branch the folder has.
  '[ -z "$4" ] || [ -z "$provisioned" ] || set -- "$provisioned" "$2" "$3"',
  'if ! git rev-parse --verify --quiet "refs/heads/$1" >/dev/null; then',
  "  git fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*' '+refs/t3/start:refs/t3/start' >&2",
  '  take_branch --no-track -B "$1" refs/t3/start',
  '  if git rev-parse --verify --quiet "refs/remotes/origin/$1" >/dev/null; then',
  '    git branch --quiet --set-upstream-to "origin/$1" >&2',
  "  fi",
  "  git update-ref -d refs/t3/start",
  "  git config --global push.autoSetupRemote true",
  'elif [ -n "$provisioned" ] && [ "$provisioned" != "$1" ]; then',
  '  take_branch "$1" --',
  "fi",
  '[ "$provisioned" = "$1" ] || git config --replace-all t3.branch "$1"',
  '[ -z "$2" ] || git config --global user.name "$2"',
  '[ -z "$3" ] || git config --global user.email "$3"',
  // A VM ends without a shutdown when the server is killed, and files not written out by then, such
  // as `.git/HEAD`, come back empty.
  '[ "$found" = "$1" ] || sync',
  `if [ -d ${GUEST_CLAUDE_DIR}/projects ]; then echo transcripts; fi`,
].join("\n");

const notProvided = new VmUnavailableError({ reason: "unsupported-platform" });

export class VmThreadWorkspace extends Context.Reference<{
  /** Boots the thread's VM, or reuses it, and provisions what its disk is missing. */
  readonly prepare: (input: {
    readonly threadId: ThreadId;
    readonly vmId: VmId;
    readonly branch: string | null;
  }) => Effect.Effect<VmHandle, VmError | VmThreadPrepareError>;
}>("t3/vm/VmThreadWorkspace", {
  // Fails closed, like the runtime: a server or harness without it prepares no guest.
  defaultValue: () => ({ prepare: () => Effect.fail(notProvided) }),
}) {}

const make = Effect.gen(function* () {
  const runtime = yield* VmRuntime;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const processRunner = yield* ProcessRunner.make();
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const readGitConfig = Effect.fn("VmThreadWorkspace.readGitConfig")(
    function* (key: string) {
      const result = yield* processRunner.run({
        command: "git",
        args: ["config", "--get", key],
        cwd: homeDirectory,
        env: hostEnvironment,
        timeout: "5 seconds",
      });
      return result.code === 0 ? result.stdout.trim() || undefined : undefined;
    },
    Effect.orElseSucceed(() => undefined),
  );
  // A guest commit carries the host user's identity, as a host thread's commit would.
  const hostGitIdentity = yield* Effect.cached(
    Effect.all({ name: readGitConfig("user.name"), email: readGitConfig("user.email") }),
  );
  // A turn's checkpoint baseline prepares the guest beside its session; two checkouts of a
  // fresh disk would race for its index.
  const vmLocks = yield* KeyedLock.make<VmId>();

  const provision = Effect.fnUntraced(function* (threadId: ThreadId, vmId: VmId, branch: string) {
    const handle = yield* runtime.ensure(vmId);
    const identity = yield* hostGitIdentity;
    const provisioned = yield* handle.exec({
      command: [
        "/bin/sh",
        "-c",
        PROVISION_SCRIPT,
        "sh",
        branch,
        identity.name ?? "",
        identity.email ?? "",
        VmId.make(threadId) === vmId ? "" : "shared",
      ],
      cwd: VM_GUEST_HOME,
      // The branch it fetches is this thread's.
      env: vmGuestProxyEnv(threadId, vmId),
    });
    if (provisioned.exitCode === UNCOMMITTED_EXIT) {
      return yield* new VmThreadUncommittedError({ threadId, cause: provisioned.stderr });
    }
    if (provisioned.exitCode === NO_REPOSITORY_EXIT) {
      return yield* new VmThreadCheckoutError({ threadId, cause: provisioned.stderr });
    }
    if (provisioned.exitCode !== 0) {
      return yield* new VmThreadCloneError({ threadId, cause: provisioned.stderr });
    }
    const mirror = vmMirrorDirectory(path, baseDir, vmId);
    const mirrored = yield* fileSystem.exists(mirror).pipe(Effect.orElseSucceed(() => false));
    if (mirrored && provisioned.stdout.trim() !== "transcripts") {
      yield* handle.copyInDirectory({ hostPath: mirror, guestPath: GUEST_CLAUDE_DIR }).pipe(
        Effect.andThen(handle.exec({ command: ["sync"], cwd: VM_GUEST_HOME })),
        Effect.mapError((cause) => new VmThreadTranscriptsError({ threadId, cause })),
      );
    }
    return handle;
  });

  return {
    prepare: Effect.fn("VmThreadWorkspace.prepare")(function* (input: {
      readonly threadId: ThreadId;
      readonly vmId: VmId;
      readonly branch: string | null;
    }) {
      if (input.branch === null) {
        return yield* new VmThreadNoBranchError({ threadId: input.threadId });
      }
      return yield* vmLocks.withLock(
        input.vmId,
        provision(input.threadId, input.vmId, input.branch),
      );
    }),
  };
});

export const layer = Layer.effect(VmThreadWorkspace, make);
