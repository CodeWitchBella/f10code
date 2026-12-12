/**
 * The host side the VM runtime runs on: the user manager's units, isolated VMs' slots and file
 * access, and the launcher, bwrap and Firecracker. A sandboxed server (`SandboxMode`) reaches the
 * first three only through the host VM broker, and its own copies of the binaries are the
 * Flatpak's, which the broker runs too. The runtime is the same either way.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SandboxMode } from "@t3tools/shared/SandboxMode";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { FLATPAK_VM_DIRECTORY, VmLauncherHost } from "./launcher.ts";
import * as SystemdUnits from "./systemdUnits.ts";
import { brokerSocket, makeVmBroker } from "./vmBroker.ts";
import { brokerSlotHost, VmSlotHost } from "./vmSlots.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    if (!(yield* SandboxMode)) return SystemdUnits.layer;
    const broker = makeVmBroker(brokerSocket(yield* HostProcess.Environment));
    const launcherHost = { ...(yield* VmLauncherHost), binaries: FLATPAK_VM_DIRECTORY };
    return Layer.mergeAll(
      Layer.succeed(
        SystemdUnits.SystemdUnits,
        SystemdUnits.makeBrokerUnits(broker, {
          binaries: FLATPAK_VM_DIRECTORY,
          systemLauncher: launcherHost.systemLauncher,
        }),
      ),
      Layer.succeed(VmSlotHost, brokerSlotHost(broker)),
      Layer.succeed(VmLauncherHost, launcherHost),
    );
  }),
);
