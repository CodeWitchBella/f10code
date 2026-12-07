import type { VmAvailability, VmState } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../i18n/messages";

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
    case "guest-agent-missing":
      return detail
        ? resolve(
            msg`The VM guest agent is missing: ${{ path: detail }}. vp run vm:image builds it.`,
          )
        : resolve(msg("This T3 Code build has no VM guest agent, so it can't run VM threads."));
    case "kvm-unavailable":
      return resolve(msg("VM threads need KVM, and /dev/kvm is not available on this server."));
    case "rootfs-missing":
      return detail
        ? resolve(msg`The VM root filesystem image is missing: ${{ path: detail }}`)
        : resolve(msg("The VM root filesystem image is missing on this server."));
    case "kernel-missing":
      return detail
        ? resolve(msg`The VM kernel is missing: ${{ path: detail }}`)
        : resolve(msg("The VM kernel is missing on this server."));
    case "firecracker-missing":
      return detail
        ? resolve(msg`Firecracker is missing: ${{ path: detail }}`)
        : resolve(msg("Firecracker is missing on this server."));
    case "host-tool-missing":
      return detail
        ? resolve(msg`VM threads need ${{ tool: detail }} on this server.`)
        : resolve(msg("VM threads need a tool this server is missing."));
    default:
      return resolve(msg("This server can't run VM threads."));
  }
}

/** The server's upkeep of its default VM image, when there is something to say about it. */
export function resolveVmImageStatus(
  availability: VmAvailability,
  resolve: MessageResolver = m,
): { readonly message: string; readonly problem: boolean } | null {
  const image = availability.image;
  if (image === undefined) return null;
  const detail = image.detail ?? "";
  switch (image.status) {
    case "updating":
      return {
        message: resolve(msg("Updating the VM image. VMs start once it's ready.")),
        problem: false,
      };
    case "failed":
      return {
        message: resolve(
          msg`Updating the VM image failed: ${{ error: detail }} build.log in the images folder has the details. Starting a VM tries again.`,
        ),
        problem: true,
      };
    case "outdated":
      return {
        message: resolve(
          msg`The VM image is out of date, and updating it needs ${{ tool: detail }} on this server.`,
        ),
        problem: true,
      };
  }
}

/** A VM workspace choice on offer, disabled while `disabledReason` says why. */
export interface VmWorkspaceOption {
  readonly disabledReason: string | null;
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
    return input.selected
      ? { disabledReason: resolve(msg("This server can't run VM threads.")) }
      : null;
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
  const disabledReason =
    resolveVmUnavailableReason(availability, resolve) ??
    (availability.image?.status === "outdated"
      ? (resolveVmImageStatus(availability, resolve)?.message ?? null)
      : null) ??
    (!input.projectIsGitRepo
      ? resolve(msg("VM threads need the project folder to be a Git repository."))
      : input.multipleModels
        ? resolve(msg("VM threads start with one model. Choose a single model to send."))
        : provider === null
          ? resolve(msg("The selected provider can't run VM threads."))
          : provider.supportsVmIsolation !== true
            ? resolve(msg`${{ provider: provider.displayName }} can't run VM threads.`)
            : null);
  return { disabledReason };
}

/**
 * The VM badge's status. A failure shows only while the VM is down: the next boot clears it.
 * `ranTurn`: a turn of the thread reached its agent, so a missing VM was deleted, not never made.
 */
export function resolveVmStatus(
  state: VmState | undefined,
  { ranTurn }: { readonly ranTurn: boolean },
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
      return {
        label: resolve(msg({ context: "VM status" })`Starting`),
        description:
          state.waitingFor === "image"
            ? resolve(msg("Updating the VM image first. The VM starts once it's ready."))
            : resolve(msg("The VM is starting.")),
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
      return ranTurn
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
