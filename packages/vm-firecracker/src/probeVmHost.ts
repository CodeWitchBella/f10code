import type { VmAvailability } from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

import { hostOsRelease, KVM_DEVICE, probeHost } from "./availability.ts";
import { serverImageDirectory } from "./guestImage.ts";
import { currentIsolation, type LauncherAptSuite } from "./launcher.ts";
import { managerSocket } from "./systemdUnits.ts";

export { isolationRefusal } from "./launcher.ts";

const probe = Effect.fnUntraced(function* (input: {
  readonly baseDir: string;
  readonly requireIsolation: boolean | undefined;
  readonly aptSuite: LauncherAptSuite;
}) {
  const environment = yield* HostProcess.Environment;
  const imageDirectory = yield* serverImageDirectory(input.baseDir);
  const { found, isolation } = yield* currentIsolation({ ...input, imageDirectory });
  const { availability } = yield* probeHost({
    imageDirectory,
    binaryDirectory: imageDirectory,
    kvmDevice: KVM_DEVICE,
    searchPath: environment.PATH,
    missingGuestAgent: Effect.undefined,
    buildsMissingImage: true,
    userManagerSocket: managerSocket(environment),
    isolated: isolation.level === "isolated",
    osRelease: hostOsRelease(false),
    aptSuite: input.aptSuite,
  });
  if (availability.reason === "unsupported-platform" || found.launcher === undefined) {
    return availability;
  }
  return { ...availability, isolation } satisfies VmAvailability;
});

/**
 * What the server of `baseDir` would answer about this host, for a CLI beside no running server.
 * A file the server fetches with its image, the launcher among them, doesn't count as missing.
 */
export const probeVmHost = Effect.fn("probeVmHost")(function* (input: {
  readonly baseDir: string;
  readonly requireIsolation: boolean | undefined;
  readonly aptSuite: LauncherAptSuite;
}) {
  const environment = yield* HostProcess.Environment;
  const uid = yield* HostProcess.UserId;
  // An SSH session may lack it, while the server, a user service, always has it.
  const XDG_RUNTIME_DIR =
    environment.XDG_RUNTIME_DIR || (uid === undefined ? undefined : `/run/user/${uid}`);
  return yield* probe(input).pipe(
    Effect.provideService(HostProcess.Environment, { ...environment, XDG_RUNTIME_DIR }),
  );
});
