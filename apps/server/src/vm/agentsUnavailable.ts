import type { VmAvailability, VmKvmFix, VmUnavailableReason } from "@t3tools/contracts/vm";
import { kvmAccessCommand, vmIsolationCommand } from "@t3tools/shared/hostCommands";
import { isolationRefusal, probeVmHost } from "@t3tools/vm-firecracker/probe";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { installedReleaseTrack } from "../cloud/releaseTrack.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { SandboxMode } from "../sandboxMode.ts";
import * as ServerSettings from "../serverSettings.ts";

/** The apt suite whose VM launcher package matches the server of this home. */
export const launcherAptSuite = (baseDir: string) =>
  installedReleaseTrack(baseDir).pipe(
    Effect.map((track) => (track === "nightly" ? ("nightly" as const) : ("stable" as const))),
  );

/** Why no VM starts here and what to do about it, for errors and the CLI, which stay English. */
const reasonAndFix = (input: Parameters<typeof agentsUnavailableMessage>[0]) => {
  const { reason, detail } = input;
  switch (reason) {
    case "unsupported-platform":
      return "VMs need Linux on x86-64 or ARM64. Run the server on such a computer and connect to it.";
    case "kvm-unavailable":
      switch (input.kvmFix?.type) {
        case undefined:
          return "VMs need KVM, and this server has no /dev/kvm. Turn on virtualization (Intel VT-x or AMD-V) in the firmware settings, or nested virtualization in a virtual machine.";
        case "launcher-package":
          return "VMs need KVM, and this server's user may not open /dev/kvm. On Ubuntu, F10 Code's VM launcher package allows it.";
        case "kvm-group":
          return "VMs need KVM, and this server's user may not open /dev/kvm. Add the user to the kvm group, then restart the computer: the group counts only from a new login, and a background service keeps the old one.";
      }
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
  readonly kvmFix?: VmKvmFix | undefined;
  /** A command on the host fixes it, which a client shows: an error never carries one. */
  readonly installable?: boolean | undefined;
}): string => {
  const fix =
    input.installable === true ? " Settings → VM threads shows the command that fixes it." : "";
  return `This server can't run agents. ${reasonAndFix(input)}${fix}`;
};

/** The same text for the CLI, which runs on the host and so prints the command itself. */
const agentsUnavailableHere = ({ kvmFix, isolation, ...availability }: VmAvailability) => {
  const { fix: isolationFix, ...refused } = isolation ?? {};
  const [message, command] = availability.available
    ? [
        `This server can't run agents. ${isolationRefusal(refused)}`,
        isolationFix === undefined ? null : vmIsolationCommand(isolationFix),
      ]
    : [
        agentsUnavailableMessage({ ...availability, kvmFix }),
        kvmFix === undefined ? null : kvmAccessCommand(kvmFix),
      ];
  return command === null
    ? message
    : `${message}\nTo fix it, run this as the server's user:\n${command}`;
};

/**
 * What the CLI says when this computer can't start VMs, as the server of this home would. None in
 * the Flatpak, whose VMs start through a helper only its running server talks to.
 */
export const hostAgentsUnavailable = Effect.fn("hostAgentsUnavailable")(function* (
  config: ServerConfig.ServerConfig["Service"],
) {
  if (yield* SandboxMode) return Option.none<string>();
  const { vm } = yield* ServerSettings.readServerSettingsFromDisk.pipe(
    Effect.provide(ManagedPolicy.layer.pipe(Layer.provideMerge(ServerConfig.layer(config)))),
  );
  const availability = yield* probeVmHost({
    baseDir: config.baseDir,
    requireIsolation: vm.vmRequireIsolation,
    aptSuite: yield* launcherAptSuite(config.baseDir),
  });
  const { available, isolation } = availability;
  return available && (isolation === undefined || isolation.level !== undefined)
    ? Option.none<string>()
    : Option.some(agentsUnavailableHere(availability));
});
