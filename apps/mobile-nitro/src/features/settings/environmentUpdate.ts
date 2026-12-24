import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import { newerFeedRelease, releaseTrackOf, serverUpdateFeedUrl } from "@t3tools/shared/cliRelease";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { connectionAtomRuntime } from "../../connection/runtime.ts";
import { m } from "../../i18n/messages.ts";

export class ReleaseNotFoundError extends Schema.TaggedError<ReleaseNotFoundError>()(
  "ReleaseNotFoundError",
  { channel: Schema.String },
) {
  override get message() {
    return m(msg`No ${{ channel: this.channel }} release was found.`);
  }
}

/** What a server reports of its install. */
type InstalledServer = Pick<ExecutionEnvironmentDescriptor, "serverVersion" | "releaseTrack">;

const findEnvironmentUpdate = Effect.fn("NitroSettings.findEnvironmentUpdate")(function* ({
  serverVersion,
  releaseTrack,
}: InstalledServer) {
  const track = releaseTrackOf(serverVersion, releaseTrack);
  const response = yield* HttpClient.get(serverUpdateFeedUrl(track));
  const version =
    response.status === 404
      ? undefined
      : newerFeedRelease(
          serverVersion,
          yield* HttpClientResponse.filterStatusOk(response).pipe(Effect.flatMap((ok) => ok.text)),
        );
  if (version === undefined) {
    return yield* new ReleaseNotFoundError({ channel: track === "nightly" ? "nightly" : "stable" });
  }
  return version;
});

export const checkEnvironmentUpdate = createRuntimeCommand(connectionAtomRuntime, {
  label: "nitro:settings:check-environment-update",
  concurrency: {
    mode: "singleFlight",
    key: (server: InstalledServer) => `${server.serverVersion} ${server.releaseTrack}`,
  },
  execute: (server: InstalledServer) =>
    findEnvironmentUpdate(server).pipe(Effect.timeout("20 seconds")),
});
