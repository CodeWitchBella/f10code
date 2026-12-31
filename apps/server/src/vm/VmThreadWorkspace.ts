/**
 * A VM thread's guest, made ready for whoever works in it: an agent or a terminal. A fresh data
 * disk gets the thread's branch checked out over its project layer, or in the thread's own Git
 * worktree beside it, and the host user's git identity, and the agents' histories go back into a
 * guest without them, so a thread goes on after its disk was deleted.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import {
  threadVmId,
  VM_WORKSPACE_PATH,
  VmId,
  vmThreadFolder,
  type VmWorktreeKept,
} from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import {
  VM_GUEST_HOME,
  type VmError,
  type VmHandle,
  VmRuntime,
  VmUnavailableError,
  vmGuestProxyEnv,
  threadDirectoryName,
  vmMirrorDirectory,
} from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { runGuestCommand } from "./guestCommand.ts";
import { missingInGuest, readVmHistories, restoredMarker, VM_HISTORIES } from "./VmHistory.ts";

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

/** The thread's files are all there: a terminal and the editor open with this, agents don't. */
export class VmThreadTranscriptsError extends Schema.TaggedError<VmThreadTranscriptsError>()(
  "VmThreadTranscriptsError",
  {
    threadId: ThreadId,
    /** What has to be free on the VM's disk, when that is too full. */
    neededMegabytes: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.neededMegabytes === undefined
      ? "T3 Code could not copy this thread's history back into its VM. Try again. If it keeps happening, open a terminal in the thread, push or copy out the work you need, then choose Delete VM. The next message starts a new VM and goes on with the conversation."
      : `The disk of this thread's VM is too full to copy the thread's history back. Open a terminal in the thread and delete files you don't need until ${this.neededMegabytes} MB are free (df -h ~ shows how much is), then send the message again.`;
  }
}

/** Git refused to make the thread's own worktree. */
export class VmThreadWorktreeError extends Schema.TaggedError<VmThreadWorktreeError>()(
  "VmThreadWorktreeError",
  {
    threadId: ThreadId,
    folder: Schema.String,
    /** Another folder in the VM has the thread's branch checked out. */
    branchInUse: Schema.Boolean,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `T3 Code could not make this thread's Git worktree ${this.folder} in its VM. ${
      this.branchInUse
        ? "Another folder there has the thread's branch checked out. Switch that folder to another branch, then try again."
        : "Check that nothing else is in that folder, then try again."
    }`;
  }
}

export class VmThreadGitTimeoutError extends Schema.TaggedError<VmThreadGitTimeoutError>()(
  "VmThreadGitTimeoutError",
  { threadId: ThreadId, minutes: Schema.Number },
) {
  override get message(): string {
    return `Git in this thread's VM didn't answer for ${this.minutes} minutes. Try again. If it keeps happening, choose Stop VM first, which keeps the VM's files.`;
  }
}

export type VmThreadPrepareError =
  | VmThreadNoBranchError
  | VmThreadCloneError
  | VmThreadCheckoutError
  | VmThreadUncommittedError
  | VmThreadWorktreeError
  | VmThreadGitTimeoutError
  | VmThreadTranscriptsError;

/** Left free by a history's return, for the agent to start. */
const HISTORY_MARGIN_BYTES = 64 * 1024 ** 2;

/** Prints which agents already have a history on the disk. */
const KEPT_HISTORIES = VM_HISTORIES.map(
  ({ agent, sentinel }) => `if [ -d ${sentinel} ]; then echo ${agent}; fi`,
).join("\n");

// Every start of a session comes by here, so it only writes what differs: a VM that stops while Git
// writes keeps the lock file for good. Git holds it for milliseconds, so one still there a second
// later is such a leftover.
const SET_GLOBAL = `set_global() {
  [ "$(git config --global --get "$1" || true)" != "$2" ] || return 0
  git config --global "$1" "$2" 2>/dev/null && return 0
  sleep 1
  rm -f ~/.gitconfig.lock
  git config --global "$1" "$2"
}`;

// A fresh disk shows its layer's detached checkout: fetch what changed since the layer was built
// and check out the thread's branch from where the git route says it starts, which is a hidden ref
// when the branch isn't on the remote yet. Plain `git push` then has to name the branch itself.
const UNCOMMITTED_EXIT = 3;
const NO_REPOSITORY_EXIT = 4;
// Only a launch into an empty thread changes its branch, so `t3.branch` naming another one means a
// terminal made this disk before that launch. A switch made in the guest leaves `t3.branch` alone.
const PROVISION_SCRIPT = [
  "set -e",
  SET_GLOBAL,
  "cd /workspace",
  "uncommitted=refs/t3/uncommitted",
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
  // No turn or terminal has been in here yet, so a lock is from a Git that was cut off.
  '[ -n "$provisioned" ] || rm -f .git/index.lock',
  // A thread in another's VM shares its folder, so it takes the branch the folder has.
  '[ -z "$4" ] || [ -z "$provisioned" ] || set -- "$provisioned" "$2" "$3"',
  'if ! git rev-parse --verify --quiet "refs/heads/$1" >/dev/null; then',
  // A pattern, since a plain name fails the fetch when there is none.
  "  git fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*' '+refs/t3/start:refs/t3/start' '+refs/t3/uncommitted*:refs/t3/uncommitted*' >&2",
  '  take_branch --no-track -B "$1" refs/t3/start',
  '  if git rev-parse --verify --quiet "refs/remotes/origin/$1" >/dev/null; then',
  '    git branch --quiet --set-upstream-to "origin/$1" >&2',
  "  fi",
  "  git update-ref -d refs/t3/start",
  "  set_global push.autoSetupRemote true",
  'elif [ -n "$provisioned" ] && [ "$provisioned" != "$1" ]; then',
  '  take_branch "$1" --',
  "fi",
  // The project folder's uncommitted files. They were fetched before the branch was made and the ref goes
  // last, so a start that was cut off goes on. `t3.changes` keeps a rename from doing this again.
  'if changes=$(git rev-parse --verify --quiet "$uncommitted^{commit}"); then',
  "  applied=$(git config --get t3.changes || true)",
  '  if [ "$applied" != "$changes" ]; then',
  // Refuses where it would overwrite something, unless that is what an earlier start left halfway.
  '    if [ "$applied" = "started $changes" ]; then',
  '      git read-tree --reset -u "$changes" >&2',
  "    else",
  '      git config --replace-all t3.changes "started $changes"',
  "      git update-index -q --refresh >&2 || true",
  '      if ! git read-tree -m -u HEAD "$changes" >&2; then',
  "        git config --unset-all t3.changes",
  `        exit ${UNCOMMITTED_EXIT}`,
  "      fi",
  "    fi",
  // The index goes back on the branch, as if the commit had been reset.
  "    git reset --quiet >&2",
  "    sync",
  '    git config --replace-all t3.changes "$changes"',
  "    found=",
  "  fi",
  '  git update-ref -d "$uncommitted"',
  "fi",
  '[ "$provisioned" = "$1" ] || git config --replace-all t3.branch "$1"',
  '[ -z "$2" ] || set_global user.name "$2"',
  '[ -z "$3" ] || set_global user.email "$3"',
  // A VM ends without a shutdown when the server is killed, and files not written out by then, such
  // as `.git/HEAD`, come back empty.
  '[ "$found" = "$1" ] || sync',
  KEPT_HISTORIES,
].join("\n");

// A thread's worktree is made when it is missing: at its first turn, after the VM was made anew, and
// when the agent removed it. Its branch is still in the VM's repository, or on a fresh disk comes
// from where the git route says it starts. `/workspace` stays as it is. It is filled elsewhere and
// then moved, so a folder that a Git which was cut off left half filled is never taken for it.
const WORKTREE_EXIT = 5;
const WORKTREE_PROVISION_SCRIPT = [
  "set -e",
  SET_GLOBAL,
  '[ -z "$2" ] || set_global user.name "$2"',
  '[ -z "$3" ] || set_global user.email "$3"',
  "set_global push.autoSetupRemote true",
  'if [ "$(git -C "$4" rev-parse --show-toplevel 2>/dev/null || true)" != "$4" ]; then',
  "  cd /workspace",
  `  git rev-parse --git-dir >/dev/null || exit ${NO_REPOSITORY_EXIT}`,
  '  if ! git rev-parse --verify --quiet "refs/heads/$1" >/dev/null; then',
  "    git fetch --quiet --prune origin '+refs/heads/*:refs/remotes/origin/*' '+refs/t3/start:refs/t3/start' >&2",
  '    git branch --quiet --no-track "$1" refs/t3/start >&2',
  '    if git rev-parse --verify --quiet "refs/remotes/origin/$1" >/dev/null; then',
  '      git branch --quiet --set-upstream-to "origin/$1" "$1" >&2',
  "    fi",
  "    git update-ref -d refs/t3/start",
  "  fi",
  '  new="${4%/*}/.new/${4##*/}"',
  '  rm -rf "$new"',
  // Git keeps the entry of one it didn't finish locked, and prune leaves those.
  '  git worktree remove --force --force "$new" >/dev/null 2>&1 || true',
  "  git worktree prune",
  '  mkdir -p "${new%/*}"',
  `  LC_ALL=C git worktree add --quiet "$new" "$1" >&2 || exit ${WORKTREE_EXIT}`,
  "  sync",
  // Git would move it into a folder that is already there.
  '  if [ -e "$4" ] && ! rmdir "$4"; then',
  '    git worktree remove --force "$new"',
  `    exit ${WORKTREE_EXIT}`,
  "  fi",
  '  git worktree move "$new" "$4" >&2',
  "  sync",
  "fi",
  KEPT_HISTORIES,
].join("\n");

// Git itself only refuses to remove a worktree with changes or untracked files, and asks the user's
// settings and the index's flags which those are. What else would go with it: commits that no branch,
// tag or remote has, now or where a detached HEAD was left (an amend or rebase leaves none that way);
// what a rebase or merge still holds; and a worktree further down, which Git doesn't see if ignored.
const KEPT_IN_PROGRESS_EXIT = 10;
const KEPT_COMMITS_EXIT = 11;
const KEPT_CHANGES_EXIT = 12;
const KEPT_WORKTREE_EXIT = 13;
// `git rebase <upstream> <branch>` and a first commit after `checkout --orphan` also leave a HEAD,
// and the reflog doesn't say if it was detached. If it was, no branch's own reflog has the commit.
const REMOVE_WORKTREE_SCRIPT = `cd "$2" || exit 1
git worktree prune
[ -e "$1" ] || exit 0
folder=$(cd "$1" && pwd -P) || exit 1
worktrees=$(git worktree list --porcelain) || exit 1
if printf '%s\\n' "$worktrees" | grep -qF -e "worktree $1/" -e "worktree $folder/"; then
  exit ${KEPT_WORKTREE_EXIT}
fi
state=$(git -C "$1" rev-parse --absolute-git-dir) || exit 1
for name in rebase-merge rebase-apply sequencer MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD BISECT_LOG; do
  [ ! -e "$state/$name" ] || exit ${KEPT_IN_PROGRESS_EXIT}
done
moves=$(git -C "$1" reflog show --format='%H %gs' HEAD --) || exit 1
branches=$(git rev-parse --git-common-dir)/logs/refs/heads
left=$(printf '%s\\n' "$moves" | {
  next=
  while read -r commit move; do
    case $next in
      "checkout: moving from $commit to "*) echo "$commit" ;;
      "rebase: checkout "* | "rebase (start): checkout "* | "commit (initial): "*)
        grep -rqs -e "$commit" "$branches" || echo "$commit" ;;
    esac
    next=$move
  done
} | sort -u)
loose=$(git -C "$1" rev-list --ignore-missing --count HEAD $left --not --branches --tags --remotes --) || exit 1
[ "$loose" = 0 ] || exit ${KEPT_COMMITS_EXIT}
index=$(mktemp) && cp "$state/index" "$index" || exit 1
trap 'rm -f "$index" "$index.flagged"' EXIT
git -C "$1" -c core.quotePath=false ls-files -v | sed -n 's/^[a-zS] //p' | while IFS= read -r file; do
  case $file in '"'*) ;; *) [ -e "$1/$file" ] || [ -L "$1/$file" ] || continue ;; esac
  printf '%s\\n' "$file"
done > "$index.flagged"
for flag in --no-assume-unchanged --no-skip-worktree; do
  GIT_INDEX_FILE=$index git -C "$1" update-index "$flag" --stdin < "$index.flagged" || exit 1
done
changes=$(GIT_INDEX_FILE=$index git -C "$1" -c core.fsmonitor=false status --porcelain --untracked-files=normal --ignore-submodules=none) || exit 1
[ -z "$changes" ] || exit ${KEPT_CHANGES_EXIT}
git worktree remove -- "$1"
`;
/** `repository` differs in tests only, which run it on the host. */
export const removeWorktreeCommand = (folder: string, repository = VM_WORKSPACE_PATH) => [
  "/bin/sh",
  "-c",
  REMOVE_WORKTREE_SCRIPT,
  "sh",
  folder,
  repository,
];
const KEPT_REASONS: Readonly<Record<number, VmWorktreeKept["reason"]>> = {
  [KEPT_IN_PROGRESS_EXIT]: "in-progress",
  [KEPT_COMMITS_EXIT]: "commits",
  [KEPT_CHANGES_EXIT]: "changes",
  [KEPT_WORKTREE_EXIT]: "worktree",
};
const REMOVE_WORKTREE_TIMEOUT = Duration.seconds(60);
/** Also for the VM to boot, and for a thread that is being made ready there. */
const REMOVE_WORKTREE_WAIT = Duration.minutes(5);
/** Longer than a big fetch takes, since a guest's Git may never answer. */
const PROVISION_TIMEOUT = Duration.minutes(15);

const notProvided = new VmUnavailableError({ reason: "unsupported-platform" });

/** What a thread works on in which VM. */
export interface VmThreadPlace {
  readonly threadId: ThreadId;
  readonly vmId: VmId;
  readonly branch: string | null;
  /** `/workspace`, or the thread's own Git worktree. */
  readonly folder: string;
}

export const vmThreadPlace = (
  thread: Pick<OrchestrationV2AppThread, "id" | "vmId" | "vmWorktreePath" | "branch">,
): VmThreadPlace => ({
  threadId: thread.id,
  vmId: threadVmId(thread),
  branch: thread.branch,
  folder: vmThreadFolder(thread),
});

/**
 * The shell of a thread's terminal in its guest, over a VM that `boot` hands over. It gets the agent's way
 * out, so allowlisted hosts answer there too, and never the client's, the instance's or the host's
 * environment. Project actions find the variables they have on a host, with the guest's folders.
 */
export const vmThreadPty =
  <E>(
    { threadId, vmId, folder }: VmThreadPlace,
    boot: Effect.Effect<VmHandle, E>,
    env: Readonly<Record<string, string>> = {},
  ) =>
  (size: { readonly cols: number; readonly rows: number }) =>
    boot.pipe(
      Effect.flatMap((handle) =>
        handle.openPty({
          ...size,
          cwd: folder,
          env: {
            ...vmGuestProxyEnv(threadId, vmId),
            ...projectScriptRuntimeEnv({
              project: { cwd: VM_WORKSPACE_PATH },
              worktreePath: folder,
            }),
            ...env,
          },
        }),
      ),
      Effect.map((process) => ({ process, shell: "bash" })),
    );

/** What a VM's new disk still lacks: the thread's branch, and the project's action on creation. */
const DISK_MARKS = ["unfinished", "project-setup"] as const;
type DiskMark = (typeof DISK_MARKS)[number];
type PathJoin = { readonly join: (...segments: ReadonlyArray<string>) => string };

const diskMarkFile = (path: PathJoin, baseDir: string, mark: DiskMark, vmId: VmId) =>
  path.join(baseDir, "vm", mark, threadDirectoryName(vmId));

/** Each exists while that is missing. */
export const vmDiskMarkFiles = (path: PathJoin, baseDir: string, vmId: VmId) =>
  DISK_MARKS.map((mark) => diskMarkFile(path, baseDir, mark, vmId));

export class VmThreadWorkspace extends Context.Reference<{
  /** Boots the thread's VM, or reuses it, and provisions what its disk is missing. */
  readonly prepare: (
    input: VmThreadPlace,
  ) => Effect.Effect<VmHandle, VmError | VmThreadPrepareError>;
  /**
   * Boots a VM for what needs no checkout and may come before one. Booted by the runtime alone, a
   * new disk would count as checked out (`checkingOut`).
   */
  readonly boot: (vmId: VmId) => Effect.Effect<VmHandle, VmError>;
  /**
   * Removes a deleted thread's Git worktree from a VM that others still work in, and says why when
   * it stays: with work in it that no branch has. The thread's branch stays in any case.
   */
  readonly removeWorktree: (input: {
    readonly vmId: VmId;
    readonly folder: string;
  }) => Effect.Effect<Option.Option<VmWorktreeKept["reason"]>, VmError>;
  /** Whether the VM is a new one that hasn't got its thread's branch yet, now and as it changes. */
  readonly checkingOut: (vmId: VmId) => Stream.Stream<boolean>;
  /** Whether the VM's disk is new, or is yet to be made, and `setupDone` wasn't called for it. */
  readonly setupPending: (vmId: VmId) => Effect.Effect<boolean>;
  /** The project's action on creation has nothing left to do on this disk. */
  readonly setupDone: (vmId: VmId) => Effect.Effect<void>;
}>("t3/vm/VmThreadWorkspace", {
  // Fails closed, like the runtime: a server or harness without it prepares no guest.
  defaultValue: () => ({
    prepare: () => Effect.fail(notProvided),
    boot: () => Effect.fail(notProvided),
    removeWorktree: () => Effect.succeedNone,
    checkingOut: () => Stream.succeed(false),
    setupPending: () => Effect.succeed(false),
    setupDone: () => Effect.void,
  }),
}) {}

const make = Effect.gen(function* () {
  const runtime = yield* VmRuntime;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const readHistories = (mirror: string) =>
    readVmHistories(mirror).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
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
  // By directory name, the VMs whose new disk still lacks it. A file each, for a server that ends
  // before that changes.
  const makeMark = Effect.fnUntraced(function* (mark: DiskMark) {
    const directory = path.dirname(diskMarkFile(path, baseDir, mark, VmId.make("vm")));
    const marked = yield* SubscriptionRef.make<ReadonlySet<string>>(
      new Set(yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))),
    );
    const set = Effect.fnUntraced(function* (vmId: VmId, isMarked: boolean) {
      const file = diskMarkFile(path, baseDir, mark, vmId);
      const name = path.basename(file);
      if ((yield* SubscriptionRef.get(marked)).has(name) === isMarked) return;
      yield* (
        isMarked
          ? fileSystem
              .makeDirectory(directory, { recursive: true })
              .pipe(Effect.andThen(fileSystem.writeFileString(file, "")))
          : fileSystem.remove(file, { force: true })
      ).pipe(Effect.ignoreCause({ log: true }));
      yield* SubscriptionRef.update(marked, (names) => {
        const next = new Set(names);
        if (isMarked) next.add(name);
        else next.delete(name);
        return next;
      });
    });
    return { marked, set };
  });
  const unfinished = yield* makeMark("unfinished");
  const projectSetup = yield* makeMark("project-setup");

  const isAbsent = (vmId: VmId) =>
    Stream.runHead(runtime.state(vmId)).pipe(
      Effect.map((state) => Option.isSome(state) && state.value.status === "absent"),
    );
  const restored = (vmId: VmId) => restoredMarker(path, vmMirrorDirectory(path, baseDir, vmId));
  // One left behind would have a new disk's history replace the mirror before the mirror is back.
  const forgetRestore = (vmId: VmId) =>
    fileSystem.remove(restored(vmId), { force: true }).pipe(Effect.orDie);
  const noteNewDisk = Effect.fnUntraced(function* (vmId: VmId) {
    if (!(yield* isAbsent(vmId))) return;
    yield* forgetRestore(vmId);
    yield* unfinished.set(vmId, true);
    yield* projectSetup.set(vmId, true);
  });

  const provision = Effect.fnUntraced(function* (
    { threadId, vmId, folder }: VmThreadPlace,
    branch: string,
  ) {
    const ownWorktree = folder !== VM_WORKSPACE_PATH;
    yield* noteNewDisk(vmId);
    const handle = yield* runtime.ensure(vmId);
    const identity = yield* hostGitIdentity;
    const answered = yield* handle
      .exec({
        command: [
          "/bin/sh",
          "-c",
          ownWorktree ? WORKTREE_PROVISION_SCRIPT : PROVISION_SCRIPT,
          "sh",
          branch,
          identity.name ?? "",
          identity.email ?? "",
          ownWorktree ? folder : VmId.make(threadId) === vmId ? "" : "shared",
        ],
        cwd: VM_GUEST_HOME,
        // The branch it fetches is this thread's.
        env: vmGuestProxyEnv(threadId, vmId),
      })
      .pipe(Effect.interruptible, Effect.timeoutOption(PROVISION_TIMEOUT));
    if (Option.isNone(answered)) {
      return yield* new VmThreadGitTimeoutError({
        threadId,
        minutes: Duration.toMinutes(PROVISION_TIMEOUT),
      });
    }
    const provisioned = answered.value;
    if (provisioned.exitCode === UNCOMMITTED_EXIT) {
      return yield* new VmThreadUncommittedError({ threadId, cause: provisioned.stderr });
    }
    if (provisioned.exitCode === NO_REPOSITORY_EXIT) {
      return yield* new VmThreadCheckoutError({ threadId, cause: provisioned.stderr });
    }
    if (ownWorktree && provisioned.exitCode === WORKTREE_EXIT) {
      return yield* new VmThreadWorktreeError({
        threadId,
        folder,
        branchInUse: /already (?:used by worktree|checked out)/.test(provisioned.stderr),
        cause: provisioned.stderr,
      });
    }
    if (provisioned.exitCode !== 0) {
      return yield* new VmThreadCloneError({ threadId, cause: provisioned.stderr });
    }
    yield* unfinished.set(vmId, false);
    const kept = provisioned.stdout.trim().split("\n");
    if (handle.createdDisk) yield* forgetRestore(vmId);
    const mirror = vmMirrorDirectory(path, baseDir, vmId);
    yield* Effect.gen(function* () {
      const complete = yield* fileSystem.exists(restored(vmId));
      const doubtful = (yield* readHistories(mirror)).filter(
        ({ agent }) => !complete || !kept.includes(agent),
      );
      if (complete && doubtful.length === 0) return;
      // Until all of it is back: a terminal opens without it, and agents can be started there.
      if (complete) yield* forgetRestore(vmId);
      if (doubtful.length > 0) {
        const { copies, bytes, free } = yield* missingInGuest(handle, doubtful).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        const needed = bytes + HISTORY_MARGIN_BYTES;
        if (copies.length > 0 && free !== undefined && free < needed) {
          return yield* new VmThreadTranscriptsError({
            threadId,
            neededMegabytes: Math.ceil(needed / 1024 ** 2),
          });
        }
        yield* Effect.forEach(copies, (copy) => handle.copyInDirectory(copy), { discard: true });
        yield* handle.exec({ command: ["sync"], cwd: VM_GUEST_HOME });
        yield* Effect.logInfo("vm.history-restored", {
          vmId,
          folders: copies.map(({ guestPath }) => guestPath),
          bytes,
        });
      }
      yield* fileSystem.makeDirectory(mirror, { recursive: true });
      yield* fileSystem.writeFileString(restored(vmId), "");
    }).pipe(
      Effect.mapError((cause) =>
        cause._tag === "VmThreadTranscriptsError"
          ? cause
          : new VmThreadTranscriptsError({ threadId, cause }),
      ),
    );
    return handle;
  });

  return {
    checkingOut: (vmId: VmId) =>
      SubscriptionRef.changes(unfinished.marked).pipe(
        Stream.map((names) => names.has(threadDirectoryName(vmId))),
        Stream.changes,
      ),
    setupPending: Effect.fn("VmThreadWorkspace.setupPending")(function* (vmId: VmId) {
      const marked = yield* SubscriptionRef.get(projectSetup.marked);
      return marked.has(threadDirectoryName(vmId)) || (yield* isAbsent(vmId));
    }),
    setupDone: Effect.fn("VmThreadWorkspace.setupDone")((vmId: VmId) =>
      projectSetup.set(vmId, false),
    ),
    prepare: Effect.fn("VmThreadWorkspace.prepare")(function* (input: VmThreadPlace) {
      if (input.branch === null) {
        return yield* new VmThreadNoBranchError({ threadId: input.threadId });
      }
      return yield* vmLocks.withLock(input.vmId, provision(input, input.branch));
    }),
    boot: Effect.fn("VmThreadWorkspace.boot")(function* (vmId: VmId) {
      yield* vmLocks.withLock(vmId, noteNewDisk(vmId));
      return yield* runtime.ensure(vmId);
    }),
    removeWorktree: Effect.fn("VmThreadWorkspace.removeWorktree")(function* ({ vmId, folder }) {
      const state = yield* Stream.runHead(runtime.state(vmId));
      if (Option.isNone(state) || state.value.status === "absent") return Option.none();
      return yield* vmLocks
        .withLock(
          vmId,
          Effect.gen(function* () {
            const handle = yield* runtime
              .ensure(vmId, { needs: "disk" })
              .pipe(
                Effect.asSome,
                Effect.catchTags({ VmNotRunningError: () => Effect.succeedNone }),
              );
            // The VM was deleted meanwhile, and the worktree with it.
            if (Option.isNone(handle)) return Option.none();
            const removed = yield* runGuestCommand(handle.value, {
              command: removeWorktreeCommand(folder),
              cwd: VM_GUEST_HOME,
              maxOutputBytes: 16 * 1024,
              timeout: REMOVE_WORKTREE_TIMEOUT,
            });
            if (Option.isSome(removed) && removed.value.exitCode === 0) return Option.none();
            yield* Effect.logInfo("Kept a deleted thread's Git worktree in its VM", {
              vmId,
              folder,
              detail: Option.match(removed, {
                onNone: () => "Git didn't answer.",
                onSome: ({ exitCode, stderr }) => `${exitCode}: ${stderr.trim().slice(0, 500)}`,
              }),
            });
            return Option.some(
              (Option.isSome(removed) ? KEPT_REASONS[removed.value.exitCode] : undefined) ??
                "other",
            );
          }),
        )
        .pipe(
          Effect.interruptible,
          Effect.timeoutOption(REMOVE_WORKTREE_WAIT),
          Effect.map(Option.getOrElse(() => Option.some("other" as const))),
        );
    }),
  };
});

export const layer = Layer.effect(VmThreadWorkspace, make);
