import type { VmUnavailableReason } from "@t3tools/contracts";
import { probeVmHost } from "@t3tools/vm-firecracker/availability";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { SandboxMode } from "../sandboxMode.ts";

/** Why no VM starts here and what to do about it, for errors and the CLI, which stay English. */
const reasonAndFix = (reason: VmUnavailableReason | undefined, detail: string | undefined) => {
  switch (reason) {
    case "unsupported-platform":
      return "VMs need Linux on x86-64. Run the server on such a computer and connect to it.";
    case "kvm-unavailable":
      return "VMs need KVM, and this server's user can't open /dev/kvm. Turn on virtualization (Intel VT-x or AMD-V) in the firmware settings, or nested virtualization in a virtual machine, and give the user access to /dev/kvm.";
    case "systemd-user-manager-missing":
      return "VMs run as systemd user services, and this server's user has no systemd user manager. On a headless server, run `loginctl enable-linger`.";
    case "host-tool-missing":
      return `VMs need ${detail ?? "a tool"} on this server. Install it and check again.`;
    case "guest-agent-missing":
    case "rootfs-missing":
    case "kernel-missing":
    case "firecracker-missing":
      return `A file VMs start from is missing${detail === undefined ? "" : `: ${detail}`} (${reason}).`;
    case "flatpak-sandbox":
      return `VMs start through the VM helper on the host, which can't be used.${detail === undefined ? "" : ` ${detail}`}`;
    case undefined:
      return "VMs can't start here.";
  }
};

export const agentsUnavailableMessage = (input: {
  readonly reason?: VmUnavailableReason | undefined;
  readonly detail?: string | undefined;
  readonly fixCommand?: string | undefined;
}): string => {
  const fix =
    input.fixCommand === undefined
      ? ""
      : ` Run \`${input.fixCommand}\` in a terminal on the host, outside F10 Code.`;
  return `This server can't run agents. ${reasonAndFix(input.reason, input.detail)}${fix}`;
};

/**
 * What the CLI says when this computer can't start VMs. None in the Flatpak, whose VMs start
 * through a helper only its running server talks to.
 */
export const hostAgentsUnavailable = Effect.gen(function* () {
  if (yield* SandboxMode) return Option.none<string>();
  const availability = yield* probeVmHost;
  return availability.available
    ? Option.none<string>()
    : Option.some(agentsUnavailableMessage(availability));
});
