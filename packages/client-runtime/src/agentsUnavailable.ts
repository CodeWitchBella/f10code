import {
  type ServerConfig,
  type ThreadId,
  type VmAvailability,
  type VmBrokerStatus,
  type VmIsolation,
  vmWorkspaceCwd,
} from "@t3tools/contracts";
import type { VmBranchState } from "./state/vcs.ts";
import { PRODUCT_NAME } from "@t3tools/shared/distribution";
import {
  kvmAccessCommand,
  vmBrokerInstallCommand,
  vmIsolationCommand,
} from "@t3tools/shared/hostCommands";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

const brokerCommand = (broker: VmBrokerStatus | undefined) =>
  broker?.installBranch === undefined ? null : vmBrokerInstallCommand(broker.installBranch);

/** Why a sandboxed server can't use its host VM broker, which the copy calls its VM helper. */
function resolveVmBrokerProblem(broker: VmBrokerStatus | undefined, resolve: M): string {
  const app = PRODUCT_NAME;
  const detail = broker?.detail;
  switch (broker?.problem) {
    case "missing":
      // With an install command, the detail is only the failed connection.
      return brokerCommand(broker) === null && detail !== undefined
        ? resolve(
            msg`${{ app }} runs in a sandbox and starts VMs through its VM helper on the host, which isn't installed or doesn't answer. ${{ detail }}`,
          )
        : resolve(
            msg`${{ app }} runs in a sandbox and starts VMs through its VM helper on the host, which isn't installed or doesn't answer.`,
          );
    case "other-version":
      return resolve(
        msg`The VM helper on the host is from another version of ${{ app }}. Restart the app, or install the helper again for this version.`,
      );
    case "other-home":
      return detail === undefined
        ? resolve(
            msg("The VM helper on the host runs VMs in another folder than this server's home."),
          )
        : resolve(
            msg`The VM helper on the host runs VMs in another folder than this server's home. ${{ detail }}`,
          );
    case undefined:
      return resolve(msg`${{ app }} runs in a sandbox and can't use its VM helper on the host.`);
  }
}

/**
 * The host command that makes VMs start: the install of a sandboxed server's VM helper, for its
 * own Flatpak branch, or access to /dev/kvm, built from the reason the server gives.
 * `machine` names where it runs: null for this computer.
 */
export function resolveVmHostFix(
  availability: VmAvailability,
  machine: string | null,
  resolve: M = mSource,
): { readonly prompt: string; readonly command: string } | null {
  if (availability.reason === "kvm-unavailable") {
    const { kvmFix } = availability;
    const command = kvmFix === undefined ? null : kvmAccessCommand(kvmFix);
    if (kvmFix === undefined || command === null) return null;
    if (kvmFix.type === "launcher-package") {
      return {
        prompt: resolve(msg("To fix it, run this in a terminal on the server's host:")),
        command,
      };
    }
    return {
      prompt:
        machine === null
          ? resolve(
              msg(
                "To allow it, run this in a terminal on this computer as the server's user, then restart the computer:",
              ),
            )
          : resolve(
              msg`To allow it, run this in a terminal on ${{ machine }} as the server's user, then restart that computer:`,
            ),
      command,
    };
  }
  const broker = availability.reason === "flatpak-sandbox" ? availability.broker : undefined;
  const command = brokerCommand(broker);
  if (command === null || broker?.problem === "other-home") return null;
  const app = PRODUCT_NAME;
  const again = broker?.problem === "other-version";
  const prompt =
    machine === null
      ? again
        ? resolve(
            msg`To install it again, run this in a terminal on this computer, outside ${{ app }}:`,
          )
        : resolve(msg`To install it, run this in a terminal on this computer, outside ${{ app }}:`)
      : again
        ? resolve(
            msg`To install it again, run this in a terminal on ${{ machine }}, outside ${{ app }}:`,
          )
        : resolve(
            msg`To install it, run this in a terminal on ${{ machine }}, outside ${{ app }}:`,
          );
  return { prompt, command };
}

/** Why this server can't run VM threads. `detail` is the missing path, tool or device. */
export function resolveVmUnavailableReason(
  availability: VmAvailability,
  resolve: M = mSource,
): string | null {
  if (availability.available) return null;
  const detail = availability.detail;
  switch (availability.reason) {
    case "unsupported-platform":
      return resolve(msg("VM threads need a Linux server on x86-64 or ARM64."));
    case "flatpak-sandbox":
      return resolveVmBrokerProblem(availability.broker, resolve);
    case "guest-agent-missing":
      return detail
        ? resolve(
            msg`The VM guest agent is missing: ${{ path: detail }}. vp run vm:image builds it.`,
          )
        : resolve(msg("This T3 Code build has no VM guest agent, so it can't run VM threads."));
    case "kvm-unavailable":
      return availability.kvmFix === undefined
        ? resolve(msg("VM threads need KVM, and /dev/kvm is not available on this server."))
        : resolve(msg("VM threads need KVM, and this server's user may not open /dev/kvm."));
    case "systemd-user-manager-missing":
      return resolve(
        msg`VM threads run as systemd user services, and this server's user has no systemd user manager. On a headless server, run ${{ command: "loginctl enable-linger" }} so it keeps running without a login.`,
      );
    // Only a development server leaves its image to the user.
    case "rootfs-missing":
      return detail
        ? resolve(
            msg`The VM root filesystem image is missing: ${{ path: detail }}. vp run vm:image builds it.`,
          )
        : resolve(msg("The VM root filesystem image is missing on this server."));
    case "kernel-missing":
      return detail
        ? resolve(msg`The VM kernel is missing: ${{ path: detail }}. vp run vm:image builds it.`)
        : resolve(msg("The VM kernel is missing on this server."));
    case "firecracker-missing":
      return detail
        ? resolve(msg`Firecracker is missing: ${{ path: detail }}. vp run vm:image builds it.`)
        : resolve(msg("Firecracker is missing on this server."));
    case "host-tool-missing":
      return detail
        ? resolve(msg`VM threads need ${{ tool: detail }} on this server.`)
        : resolve(msg("VM threads need a tool this server is missing."));
    default:
      return resolve(msg("This server can't run VM threads."));
  }
}

/** What the user does about `reason`, for the reasons whose text doesn't already say it. */
export function resolveVmUnavailableFix(availability: VmAvailability, resolve: M): string | null {
  const app = PRODUCT_NAME;
  switch (availability.reason) {
    case "unsupported-platform":
      return resolve(
        msg`Install ${{ app }} on a Linux computer (x86-64 or ARM64) and connect to it from here.`,
      );
    case "kvm-unavailable":
      return availability.kvmFix === undefined
        ? resolve(
            msg(
              "Turn on virtualization (Intel VT-x or AMD-V) in the computer's firmware settings, or nested virtualization if it is a virtual machine itself.",
            ),
          )
        : null;
    case "host-tool-missing":
      return resolve(msg("Install it there, then refresh the providers in Settings."));
    default:
      return null;
  }
}

export interface AgentsUnavailable {
  readonly title: string;
  readonly reason: string;
  /** What to do about it; leads into `command` when there is one. */
  readonly fix: string | null;
  readonly command: string | null;
}

/**
 * The one state of a server whose VMs can't start, so it runs no agent. `machine` names where
 * its commands run: null for this computer. Null when it can run agents, or hasn't said.
 */
export function resolveAgentsUnavailable(
  config: Pick<ServerConfig, "vmAvailability"> | null | undefined,
  machine: string | null,
  resolve: M = mSource,
): AgentsUnavailable | null {
  const availability = config?.vmAvailability;
  if (availability === undefined) return null;
  const title = resolve(msg("This server can't run agents"));
  const reason = resolveVmUnavailableReason(availability, resolve);
  if (reason !== null) {
    const broker = resolveVmHostFix(availability, machine, resolve);
    return {
      title,
      reason,
      fix: broker?.prompt ?? resolveVmUnavailableFix(availability, resolve),
      command: broker?.command ?? null,
    };
  }
  const image = resolveVmImageStatus(availability, resolve);
  if (image?.blocking === true) return { title, reason: image.message, fix: null, command: null };
  const isolation =
    availability.isolation === undefined
      ? null
      : resolveVmIsolation(availability.isolation, resolve);
  if (isolation?.blocking !== true) return null;
  return {
    title,
    reason: isolation.reason ?? isolation.message,
    fix: isolation.fixPrompt,
    command: isolation.fixCommand,
  };
}

/**
 * Why a thread takes no more messages: it ran on the host, from before agents ran only in VMs. A
 * thread without a turn is no such thread, since its first one starts a VM.
 */
export function resolveHostThreadLock(
  thread:
    | { readonly isolation?: string | undefined; readonly latestRun: object | null }
    | null
    | undefined,
  resolve: M = mSource,
): AgentsUnavailable | null {
  if (!thread || thread.isolation === "vm" || thread.latestRun === null) return null;
  return {
    title: resolve(msg("This thread can only be read")),
    reason: resolve(
      msg(
        "This thread runs on the host, and this server runs agents only in VMs. Start a new thread to continue.",
      ),
    ),
    fix: null,
    command: null,
  };
}

/**
 * The folders a client shows for a thread. `git` is on the host, so a thread in a VM has none: the
 * project folder is not its workspace. `files` names the VM's workspace to the file RPCs, and is
 * null until that has the thread's branch (`vmThreadHasFiles`).
 */
export function resolveThreadFolders(
  thread:
    | {
        readonly id: ThreadId;
        readonly isolation?: string | undefined;
        readonly vmWorktreePath?: string | undefined;
        readonly latestRun: object | null;
      }
    | null
    | undefined,
  hostCwd: string | null,
  vmHasFiles: boolean | undefined,
): { readonly git: string | null; readonly files: string | null } {
  if (!thread) return { git: hostCwd, files: null };
  if (thread.isolation === "vm") {
    return {
      git: null,
      files: vmHasFiles === true ? vmWorkspaceCwd(thread.id, thread.vmWorktreePath) : null,
    };
  }
  return { git: hostCwd, files: thread.latestRun === null ? null : hostCwd };
}

/** The state as plain text, for clients that show it in one block. The command gets its own line. */
export function agentsUnavailableText(state: AgentsUnavailable): string {
  const sentence = [state.reason, state.fix].filter((part) => part !== null).join(" ");
  return state.command === null ? sentence : `${sentence}\n${state.command}`;
}

/** What a new thread's VM works on: a branch of its own, or one the remote has. */
export function vmOnlyWorkspaceLabel(
  workspaceMode: "local" | "worktree",
  resolve: M = mSource,
): string {
  return workspaceMode === "worktree"
    ? resolve(msg("New branch"))
    : resolve(msg("Existing branch"));
}

/** What a new thread's VM won't have of the chosen branch. */
export function vmBranchNotice(
  input: {
    readonly workspaceMode: "local" | "worktree";
    readonly branch: string | null;
    /** Null until the server has answered. */
    readonly state: VmBranchState | null;
    /** A prepared pull request's branch, which can come from a fork the list doesn't have. */
    readonly pullRequestBranch?: string | null | undefined;
  },
  resolve: M = mSource,
): string | null {
  const { branch, state } = input;
  if (branch === null || state === null) return null;
  if (state.missing) {
    return input.workspaceMode === "worktree" || branch === input.pullRequestBranch
      ? null
      : resolve(msg`${{ branch }} isn't on the remote. Push it first, or pick another branch.`);
  }
  const { unpushedCommits: commits, uncommittedFiles: files } = state;
  if (commits > 0 && files > 0) {
    return resolve(
      msg`${plural(
        { commits },
        {
          one: part`${{ commits }} commit on ${{ branch }} isn't pushed`,
          other: part`${{ commits }} commits on ${{ branch }} aren't pushed`,
        },
      )} and ${plural(
        { files },
        {
          one: part`${{ files }} file isn't committed`,
          other: part`${{ files }} files aren't committed`,
        },
      )}, so the VM won't have them.`,
    );
  }
  if (files > 0) {
    return resolve(
      msg`${plural(
        { files },
        {
          one: part`${{ files }} uncommitted file on ${{ branch }} won't be in the VM.`,
          other: part`${{ files }} uncommitted files on ${{ branch }} won't be in the VM.`,
        },
      )}`,
    );
  }
  return commits === 0
    ? null
    : resolve(
        msg`${plural(
          { count: commits },
          {
            one: part`${{ count: commits }} commit on ${{ branch }} isn't pushed, so the VM won't have it.`,
            other: part`${{ count: commits }} commits on ${{ branch }} aren't pushed, so the VM won't have them.`,
          },
        )}`,
      );
}

/** Why no thread starts without a project. */
export function vmOnlyScratchReason(resolve: M = mSource): string {
  return resolve(
    msg("Agents run in VMs, and a VM starts from a project, so every thread needs one."),
  );
}

/**
 * The server's download and upkeep of its VM image, when there is something to say about it.
 * `blocking`: no VM can start until the server has the tool `detail` names, which only servers
 * that built their own image report.
 */
export function resolveVmImageStatus(
  availability: VmAvailability,
  resolve: M = mSource,
): {
  readonly message: string;
  readonly problem: boolean;
  readonly blocking: boolean;
} | null {
  const image = availability.image;
  if (image === undefined) return null;
  const detail = image.detail ?? "";
  switch (image.status) {
    case "missing":
      return image.detail === undefined
        ? {
            message: resolve(
              msg(
                "The VM image isn't downloaded yet. Starting the first VM thread downloads it, which can take a few minutes.",
              ),
            ),
            problem: false,
            blocking: false,
          }
        : {
            message: resolve(
              msg`The VM image isn't built yet, and building it needs ${{ tool: detail }} on this server.`,
            ),
            problem: true,
            blocking: true,
          };
    case "building":
      return {
        message: resolve(
          msg("Downloading the VM image, which can take a few minutes. VMs start once it's ready."),
        ),
        problem: false,
        blocking: false,
      };
    case "updating":
      return {
        message: resolve(msg("Updating the VM image. VMs start once it's ready.")),
        problem: false,
        blocking: false,
      };
    case "failed":
      return {
        // Servers from before image folders don't name the log.
        message:
          image.log === undefined
            ? resolve(
                msg`Downloading the VM image failed: ${{ error: detail }} build.log in the images folder has the details. Starting a VM tries again.`,
              )
            : resolve(
                msg`Downloading the VM image failed: ${{ error: detail }} ${{ log: image.log }} has the details. Starting a VM tries again.`,
              ),
        problem: true,
        blocking: false,
      };
    case "outdated":
      return {
        message: resolve(
          msg`The VM image is out of date, and updating it needs ${{ tool: detail }} on this server.`,
        ),
        problem: true,
        blocking: true,
      };
  }
}

/**
 * The isolation level VMs start at, as the VM settings show it. `blocking`: no level is possible,
 * so no VM starts. `fixCommand` raises the level, or lets VMs start at all.
 */
export function resolveVmIsolation(
  isolation: VmIsolation,
  resolve: M = mSource,
): {
  readonly message: string;
  readonly reason: string | null;
  /** Leads into `fixCommand`. */
  readonly fixPrompt: string | null;
  readonly blocking: boolean;
  readonly fixCommand: string | null;
} {
  const message =
    isolation.level === "isolated"
      ? resolve(
          msg(
            "VMs run isolated: each as a user ID of its own with no groups, in a jail under Landlock.",
          ),
        )
      : isolation.level === "contained"
        ? resolve(
            msg(
              "VMs run contained: as your user, in a sandboxed service under Landlock, but not isolated from each other.",
            ),
          )
        : resolve(msg("VMs can't start on this server."));
  const reason = (() => {
    switch (isolation.reason) {
      case "launcher-missing":
        return isolation.detail === undefined
          ? resolve(msg("The VM launcher, f10-vm-launch, is missing."))
          : resolve(
              msg`The VM launcher, f10-vm-launch, can't run: ${{ detail: isolation.detail }}`,
            );
      case "landlock-unavailable":
        return resolve(msg("This host's kernel has no Landlock, which every VM needs."));
      case "userns-unavailable":
        return isolation.detail === undefined
          ? resolve(msg("This host isn't set up for isolated VMs."))
          : resolve(msg`This host isn't set up for isolated VMs: ${{ detail: isolation.detail }}`);
      case "subids-missing":
        return resolve(
          msg(
            "Your user has too few subordinate IDs (/etc/subuid and /etc/subgid) for isolated VMs.",
          ),
        );
      default:
        return null;
    }
  })();
  const fixCommand = isolation.fix === undefined ? null : vmIsolationCommand(isolation.fix);
  return {
    message,
    reason,
    fixPrompt:
      fixCommand === null
        ? null
        : isolation.level === undefined
          ? resolve(msg("To fix it, run this in a terminal on the server's host:"))
          : resolve(msg("To isolate them, run this in a terminal on the server's host:")),
    blocking: isolation.level === undefined,
    fixCommand,
  };
}
