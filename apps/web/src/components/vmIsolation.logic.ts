import {
  resolveVmImageStatus,
  resolveVmIsolation,
  resolveVmUnavailableReason,
} from "@t3tools/client-runtime/agents-unavailable";
import type { VmAvailability, VmState } from "@t3tools/contracts/vm";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../i18n/messages";

/**
 * A VM workspace choice on offer, disabled while `disabledReason` says why. `note` is what its
 * menu entry says: the disabled reason, or what the VM image's build means for a start.
 */
export interface VmWorkspaceOption {
  readonly disabledReason: string | null;
  readonly note: string | null;
}

/** Whether a new thread's VM can start: `null` until the server has said, else with why it can't. */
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
  },
  resolve: MessageResolver = mSource,
): VmWorkspaceOption | null {
  const { availability, provider } = input;
  if (availability === undefined) return null;
  const image = resolveVmImageStatus(availability, resolve);
  const isolation =
    availability.isolation === undefined
      ? null
      : resolveVmIsolation(availability.isolation, resolve);
  const disabledReason =
    resolveVmUnavailableReason(availability, resolve) ??
    (image?.blocking === true ? image.message : null) ??
    (isolation?.blocking === true ? (isolation.reason ?? isolation.message) : null) ??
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
  resolve: MessageResolver = mSource,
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

/** How the VM is isolated, for the VM badge's tooltip. */
export function resolveVmIsolationLevel(
  state: VmState | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  if (state?.isolation === "isolated") {
    return resolve(msg("Isolated: runs as a user ID of its own, under Landlock."));
  }
  if (state?.isolation === "contained") {
    return resolve(msg("Contained: runs as your user, sandboxed, under Landlock."));
  }
  return null;
}
