/**
 * The host side the VM runtime runs on: the user manager's units, isolated VMs' slots and file
 * access, and the launcher, bwrap and Firecracker. A sandboxed server (`SandboxMode`) reaches the
 * first three only through the host VM broker, and its own copies of the binaries are the
 * Flatpak's, which the broker runs too. The runtime is the same either way.
 */
import { SANDBOX_HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SandboxMode } from "@t3tools/shared/SandboxMode";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import { FLATPAK_VM_DIRECTORY, VmLauncherHost } from "./launcher.ts";
import * as SystemdUnits from "./systemdUnits.ts";
import {
  brokerInstallCommand,
  brokerSocket,
  makeVmBroker,
  oldBrokerSocket,
  probeBrokerHost,
  removeBrokerSetup,
} from "./vmBroker.ts";
import { VmRuntimeConfig } from "./VmRuntime.ts";
import { brokerSlotHost, VmSlotHost } from "./vmSlots.ts";

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    if (!(yield* SandboxMode)) return SystemdUnits.layer;
    const environment = yield* HostProcess.Environment;
    const inFlatpak = yield* HostProcess.InFlatpak;
    const path = yield* Path.Path;
    const { baseDir } = yield* VmRuntimeConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const socket = brokerSocket(environment, inFlatpak);
    const oldSocket = oldBrokerSocket(socket);
    const broker = makeVmBroker(
      socket,
      oldSocket === undefined
        ? undefined
        : {
            socket: oldSocket,
            exists: fileSystem.exists(oldSocket).pipe(Effect.orElseSucceed(() => false)),
          },
    );
    // Unreadable is not "outside a Flatpak": the file exists (`InFlatpak`), and the command needs it.
    const flatpakInfo = inFlatpak
      ? yield* fileSystem.readFileString("/.flatpak-info").pipe(
          Effect.map(Result.succeed),
          Effect.catch((error) => Effect.succeed(Result.fail(error.message))),
        )
      : undefined;
    // Install records the app's `$XDG_DATA_HOME/<home>/vm` as the broker's: the desktop's
    // default home for the sandboxed server, trimmed as the desktop trims it.
    const dataHome = environment.XDG_DATA_HOME?.trim();
    const brokerHome =
      inFlatpak && dataHome !== undefined && path.isAbsolute(dataHome)
        ? path.join(dataHome, SANDBOX_HOME_DIRECTORY_NAME)
        : undefined;
    const launcherHost = {
      ...(yield* VmLauncherHost),
      binaries: FLATPAK_VM_DIRECTORY,
      broker: {
        probe: probeBrokerHost(broker),
        installCommand: brokerInstallCommand(flatpakInfo),
        otherHome:
          brokerHome === undefined || path.resolve(baseDir) === brokerHome
            ? undefined
            : `This server's home is ${baseDir} (T3CODE_HOME), but the VM broker runs VMs only in ${path.join(brokerHome, "vm")}.`,
        removeSetup: removeBrokerSetup(broker),
      },
    };
    return Layer.mergeAll(
      Layer.succeed(
        SystemdUnits.SystemdUnits,
        SystemdUnits.makeBrokerUnits(broker, {
          binaries: FLATPAK_VM_DIRECTORY,
          systemLauncher: launcherHost.systemLauncher,
          slotsDirectory: path.join(baseDir, "vm", "slots"),
        }),
      ),
      Layer.succeed(VmSlotHost, brokerSlotHost(broker)),
      Layer.succeed(VmLauncherHost, launcherHost),
    );
  }),
);
