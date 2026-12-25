import { ProjectId, ProviderInstanceId, VmKvmFix, VmUnavailableReason } from "@t3tools/contracts";
import { SEVERAL_REMOTES } from "@t3tools/vm-firecracker/git-refs";
import * as Schema from "effect/Schema";

import { agentsUnavailableMessage } from "../vm/agentsUnavailable.ts";

// A VM launch this server cannot start fails with one of these rather than fall back to the host.

export class ThreadLaunchVmRepositoriesError extends Schema.TaggedError<ThreadLaunchVmRepositoriesError>()(
  "ThreadLaunchVmRepositoriesError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "A VM thread checks out the project's repository only; it takes no repositories.";
  }
}

export class ThreadLaunchVmUnavailableError extends Schema.TaggedError<ThreadLaunchVmUnavailableError>()(
  "ThreadLaunchVmUnavailableError",
  {
    projectId: ProjectId,
    reason: Schema.optional(VmUnavailableReason),
    /** Why a sandboxed server's host VM broker can't be used, or what is missing. */
    detail: Schema.optional(Schema.String),
    kvmFix: Schema.optional(VmKvmFix),
    /** A command on the host fixes it. */
    installable: Schema.optional(Schema.Boolean),
  },
) {
  override get message(): string {
    return agentsUnavailableMessage(this);
  }
}

export class ThreadLaunchVmNotRepositoryError extends Schema.TaggedError<ThreadLaunchVmNotRepositoryError>()(
  "ThreadLaunchVmNotRepositoryError",
  {
    projectId: ProjectId,
    projectTitle: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const project = this.projectTitle ?? this.projectId;
    return this.cause === undefined
      ? `Project "${project}" is not a Git repository, so it cannot start a VM thread.`
      : `Git cannot use the repository of project "${project}", so it cannot start a VM thread. Check the repository's Git configuration, such as a core.worktree that points outside the project folder.`;
  }
}

export class ThreadLaunchVmNoProjectError extends Schema.TaggedError<ThreadLaunchVmNoProjectError>()(
  "ThreadLaunchVmNoProjectError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "A thread without a project cannot start a VM thread: a VM works on a project's Git repository. Start the thread in a project instead.";
  }
}

export class ThreadLaunchVmNoCheckoutBranchError extends Schema.TaggedError<ThreadLaunchVmNoCheckoutBranchError>()(
  "ThreadLaunchVmNoCheckoutBranchError",
  { projectId: ProjectId, projectTitle: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return `The folder of project "${this.projectTitle ?? this.projectId}" has no branch checked out, so there is no branch for a VM to work on. Switch the folder to a branch, or start a new VM.`;
  }
}

export class ThreadLaunchVmBranchMissingError extends Schema.TaggedError<ThreadLaunchVmBranchMissingError>()(
  "ThreadLaunchVmBranchMissingError",
  {
    projectId: ProjectId,
    branch: Schema.String,
    /** With a remote, the branch would have to be there. */
    remote: Schema.Literals(["none", "remote", "several"]),
  },
) {
  override get message(): string {
    switch (this.remote) {
      case "remote":
        return `Branch "${this.branch}" isn't on the project's Git remote, so a VM can't work on it. Push it first, or start a new branch.`;
      case "none":
        return `The project's repository has no branch "${this.branch}". Choose another branch, or start a new one.`;
      case "several":
        return SEVERAL_REMOTES;
    }
  }
}

export class ThreadLaunchVmProviderUnsupportedError extends Schema.TaggedError<ThreadLaunchVmProviderUnsupportedError>()(
  "ThreadLaunchVmProviderUnsupportedError",
  { projectId: ProjectId, providerInstanceId: ProviderInstanceId },
) {
  override get message(): string {
    return `Provider instance "${this.providerInstanceId}" cannot run VM threads. Choose one that can.`;
  }
}

export class ThreadLaunchVmProviderNotReadyError extends Schema.TaggedError<ThreadLaunchVmProviderNotReadyError>()(
  "ThreadLaunchVmProviderNotReadyError",
  {
    projectId: ProjectId,
    providerInstanceId: ProviderInstanceId,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `Provider instance "${this.providerInstanceId}" is not ready${this.detail === undefined ? "" : ` (${this.detail})`}, so it cannot start a VM thread. Set it up in Settings → Providers first.`;
  }
}

export class ThreadLaunchHostThreadRefusedError extends Schema.TaggedError<ThreadLaunchHostThreadRefusedError>()(
  "ThreadLaunchHostThreadRefusedError",
  { projectId: ProjectId },
) {
  override get message(): string {
    return "F10 Code runs agents only in VMs, so it starts no thread in an existing worktree. Start a new thread from its branch instead.";
  }
}

export const ThreadLaunchVmError = Schema.Union([
  ThreadLaunchHostThreadRefusedError,
  ThreadLaunchVmRepositoriesError,
  ThreadLaunchVmUnavailableError,
  ThreadLaunchVmNotRepositoryError,
  ThreadLaunchVmNoProjectError,
  ThreadLaunchVmNoCheckoutBranchError,
  ThreadLaunchVmBranchMissingError,
  ThreadLaunchVmProviderNotReadyError,
  ThreadLaunchVmProviderUnsupportedError,
]);
export type ThreadLaunchVmError = typeof ThreadLaunchVmError.Type;

export const isThreadLaunchVmError = Schema.is(ThreadLaunchVmError);
