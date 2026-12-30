import type { ReleaseTrack } from "@t3tools/shared/cliRelease";
import { flatpakInfoName } from "@t3tools/shared/flatpakOverride";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/** Where the manifest unpacks the server archive, a server that runs without the runtime's libraries. */
export const FLATPAK_SERVER_EXECUTABLE = "/app/server/t3";

/**
 * Whether this process runs in a Flatpak, and so its server in the sandbox with VM threads only.
 * Fails closed: `FLATPAK_ID` alone counts.
 */
export const isSandboxed = Effect.gen(function* () {
  return Boolean((yield* HostProcess.Environment).FLATPAK_ID);
});

/** The branch the Flatpak portal updates, which is this install's track; undefined outside one. */
export const releaseTrack = Effect.map(
  HostProcess.FlatpakInfo,
  (info): ReleaseTrack | undefined => {
    const branch = flatpakInfoName(info, "Instance", "branch");
    return branch === undefined ? undefined : branch === "nightly" ? "nightly" : "latest";
  },
);
