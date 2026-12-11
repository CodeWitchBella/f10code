import type { VmAvailability, VmJailerStatus, VmState } from "@t3tools/contracts";
import { LINUX_DESKTOP_ENTRY_ID } from "@t3tools/shared/distribution";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

const FLATPAK_HOST_ACCESS_COMMAND = `flatpak override --user --talk-name=org.freedesktop.Flatpak ${LINUX_DESKTOP_ENTRY_ID}`;

/** Why this server can't run VM threads. `detail` is the missing path, tool or device. */
export function resolveVmUnavailableReason(
  availability: VmAvailability,
  resolve: MessageResolver = m,
): string | null {
  if (availability.available) return null;
  const detail = availability.detail;
  switch (availability.reason) {
    case "unsupported-platform":
      return resolve(msg("VM threads need a Linux x86-64 server."));
    case "flatpak-sandbox":
      return resolve(
        msg`T3 Code's Flatpak can't run programs outside its sandbox, so its server runs inside it, where VM threads can't. Allow it again with ${{ command: FLATPAK_HOST_ACCESS_COMMAND }} and restart T3 Code.`,
      );
    case "guest-agent-missing":
      return detail
        ? resolve(
            msg`The VM guest agent is missing: ${{ path: detail }}. vp run vm:image builds it.`,
          )
        : resolve(msg("This T3 Code build has no VM guest agent, so it can't run VM threads."));
    case "kvm-unavailable":
      return resolve(msg("VM threads need KVM, and /dev/kvm is not available on this server."));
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

/**
 * The server's download and upkeep of its VM image, when there is something to say about it.
 * `blocking`: no VM can start until the server has the tool `detail` names, which only servers
 * that built their own image report.
 */
export function resolveVmImageStatus(
  availability: VmAvailability,
  resolve: MessageResolver = m,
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
 * The host's jailer setup as the VM settings show it, and what it means for VM starts while
 * `required` (`vmRequireJailer`). `blocking`: required and not working, so no VM can start.
 */
export function resolveVmJailerStatus(
  jailer: VmJailerStatus,
  required: boolean,
  resolve: MessageResolver = m,
): {
  readonly message: string;
  readonly consequence: string | null;
  readonly jailed: boolean;
  readonly blocking: boolean;
  readonly installCommand: string | null;
} {
  const installCommand = jailer.installCommand ?? null;
  if (jailer.status === "jailed") {
    return {
      message: resolve(msg("Jailed. VMs run under Firecracker's jailer.")),
      consequence: null,
      jailed: true,
      blocking: false,
      installCommand: null,
    };
  }
  const message =
    jailer.status === "not-installed"
      ? resolve(msg("The jailer isn't installed."))
      : jailer.detail === undefined
        ? resolve(msg("The jailer setup is out of date."))
        : resolve(msg`The jailer setup is out of date: ${{ detail: jailer.detail }}`);
  return {
    message,
    consequence: required
      ? resolve(
          msg("VMs can't start until it's installed. Run this in a terminal on the server's host:"),
        )
      : resolve(
          msg(
            "VMs run without it, as your user. To jail them, run this in a terminal on the server's host:",
          ),
        ),
    jailed: false,
    blocking: required,
    installCommand,
  };
}

/**
 * A VM workspace choice on offer, disabled while `disabledReason` says why. `note` is what its
 * menu entry says: the disabled reason, or what the VM image's build means for a start.
 */
export interface VmWorkspaceOption {
  readonly disabledReason: string | null;
  readonly note: string | null;
}

/**
 * The composer's VM choice. `null` hides it: the server predates VM threads or can never run one
 * there. Otherwise it is offered, disabled with the reason it can't start a VM thread now. A VM
 * already chosen stays on show, so the send refuses rather than start a host worktree.
 */
export function resolveVmWorkspaceOption(
  input: {
    readonly availability: VmAvailability | undefined;
    readonly projectIsGitRepo: boolean;
    readonly provider: {
      readonly displayName: string;
      readonly supportsVmIsolation?: boolean | undefined;
    } | null;
    /** Several models are selected for one send. */
    readonly multipleModels: boolean;
    readonly selected: boolean;
  },
  resolve: MessageResolver = m,
): VmWorkspaceOption | null {
  const { availability, provider } = input;
  if (availability === undefined) {
    if (!input.selected) return null;
    const disabledReason = resolve(msg("This server can't run VM threads."));
    return { disabledReason, note: disabledReason };
  }
  if (
    !input.selected &&
    !availability.available &&
    (availability.reason === undefined ||
      availability.reason === "unsupported-platform" ||
      availability.reason === "kvm-unavailable")
  ) {
    return null;
  }
  const image = resolveVmImageStatus(availability, resolve);
  const disabledReason =
    resolveVmUnavailableReason(availability, resolve) ??
    (image?.blocking === true ? image.message : null) ??
    (!input.projectIsGitRepo
      ? resolve(msg("VM threads need the project folder to be a Git repository."))
      : input.multipleModels
        ? resolve(msg("VM threads start with one model. Choose a single model to send."))
        : provider === null
          ? resolve(msg("The selected provider can't run VM threads."))
          : provider.supportsVmIsolation !== true
            ? resolve(msg`${{ provider: provider.displayName }} can't run VM threads.`)
            : null);
  return {
    disabledReason,
    note: disabledReason ?? (image !== null && !image.problem ? image.message : null),
  };
}

/** The VM badge's status. A failure shows only while the VM is down: the next boot clears it. */
export function resolveVmStatus(
  state: VmState | undefined,
  resolve: MessageResolver = m,
): {
  readonly label: string | null;
  readonly description: string;
  readonly failure: string | null;
} {
  if (state === undefined) {
    return { label: null, description: resolve(msg("This thread runs in a VM.")), failure: null };
  }
  const failure =
    state.failure !== undefined && (state.status === "stopped" || state.status === "absent")
      ? state.failure
      : null;
  if (failure !== null) {
    return {
      label:
        failure.stage === "exited"
          ? resolve(msg("Stopped unexpectedly"))
          : resolve(msg("Failed to start")),
      description: resolve(msg("The next turn or terminal tries to start the VM again.")),
      failure: failure.message,
    };
  }
  switch (state.status) {
    case "running":
      return {
        label: resolve(msg({ context: "VM status" })`Running`),
        description: resolve(msg("The agent and this thread's terminals run in this VM.")),
        failure: null,
      };
    case "starting":
      if (state.waitingFor === "image") {
        return {
          label: resolve(msg({ context: "VM status" })`Downloading image`),
          description: resolve(
            msg(
              "Downloading the VM image first, which can take a few minutes. The VM starts once it's ready.",
            ),
          ),
          failure: null,
        };
      }
      if (state.waitingFor === "setup") {
        return {
          label: resolve(msg({ context: "VM status" })`Running setup`),
          description: resolve(
            msg(
              "Running the project's VM setup first, which can take a while. The VM starts once it's done.",
            ),
          ),
          failure: null,
        };
      }
      return {
        label: resolve(msg({ context: "VM status" })`Starting`),
        description: resolve(msg("The VM is starting.")),
        failure: null,
      };
    case "stopping":
      return {
        label: resolve(msg({ context: "VM status" })`Stopping`),
        description: resolve(msg("The VM is stopping.")),
        failure: null,
      };
    case "stopped":
      return state.hibernated === true
        ? {
            label: resolve(msg({ context: "VM status" })`Hibernated`),
            description: resolve(
              msg(
                "The VM is saved with what it was running. The next turn or terminal resumes it.",
              ),
            ),
            failure: null,
          }
        : {
            label: resolve(msg({ context: "VM status" })`Stopped`),
            description: resolve(
              msg("The VM is stopped and keeps its disk. The next turn or terminal starts it."),
            ),
            failure: null,
          };
    case "absent":
      return state.deleted === true
        ? {
            label: resolve(msg({ context: "VM status" })`Deleted`),
            description: resolve(
              msg(
                "This thread's VM was deleted. The next turn or terminal creates a new one from the thread's branch.",
              ),
            ),
            failure: null,
          }
        : {
            label: resolve(msg({ context: "VM status" })`Not created`),
            description: resolve(
              msg(
                "This thread has no VM yet. The next turn or terminal creates one from the thread's branch.",
              ),
            ),
            failure: null,
          };
  }
}

/** Whether the VM is jailed, for the VM badge's tooltip. Only a running VM says it isn't. */
export function resolveVmJailing(
  state: VmState | undefined,
  resolve: MessageResolver = m,
): string | null {
  if (state?.jailed === true) return resolve(msg("Jailed by Firecracker's jailer."));
  if (state?.status === "running") return resolve(msg("Runs without Firecracker's jailer."));
  return null;
}
