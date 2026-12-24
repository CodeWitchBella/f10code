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
