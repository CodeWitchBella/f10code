// Has the gateway install the one from this server's release. The gateway trusts nothing here: it
// checks our signature itself, so this only delivers files and fetches them again when they broke.
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as HttpClient from "effect/http/HttpClient";

import * as HostProcess from "@t3tools/shared/HostProcess";

import packageJson from "../../package.json" with { type: "json" };
import {
  fetchGatewayRelease,
  isUnpublishedRelease,
  pinnedRuntimePaths,
  restorePinnedGateway,
} from "../cloud/pinnedRuntime.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { managedUpdateRefusal, updateReleaseBaseUrl } from "../policy/managedUpdates.ts";
import * as ProcessRunner from "../processRunner.ts";
import { ServerActivation } from "../serverActivation.ts";
import { GATEWAY_BINARY_NAME } from "./gatewayEntry.ts";
import type { StageResult } from "./linkFrames.ts";

/**
 * Installing stops this server, so an offline host tries again only while it has just started. The
 * next start tries too.
 */
const OFFLINE_RETRY = Schedule.exponential("5 seconds").pipe(
  Schedule.upTo({ duration: Duration.minutes(5) }),
);
const ANSWER_TIMEOUT = Duration.minutes(2);
/** Refusals a damaged or half-written download explains. */
const BROKEN_FILES = new Set(["signature", "manifest", "missing"]);
/** Already newer, or known not to work here: nothing to do before the next release. */
const SETTLED = new Set(["not_newer", "failed_before", "not_covered", "no_key"]);

export interface GatewayUpdateInput {
  readonly baseDir: string;
  readonly version: string;
  readonly releaseBaseUrl: string | undefined;
  readonly stage: (version: string) => Effect.Effect<StageResult>;
}

export const updateGateway = Effect.fn("gateway.update")(function* (input: GatewayUpdateInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const release = {
    baseDir: input.baseDir,
    version: input.version,
    releaseBaseUrl: input.releaseBaseUrl,
    fs,
    path,
    platform,
    arch: yield* HostProcess.Architecture,
    runner: yield* ProcessRunner.ProcessRunner,
    httpClient: yield* HttpClient.HttpClient,
  };
  const { versionDir } = pinnedRuntimePaths(path, input.baseDir, input.version, platform);
  // Started from somewhere else: there is no release here to install the gateway of.
  if (!(yield* fs.exists(path.join(versionDir, GATEWAY_BINARY_NAME)))) return;

  const online = <A, E, R>(download: Effect.Effect<A, E, R>) =>
    download.pipe(
      Effect.retry({ schedule: OFFLINE_RETRY, while: (error) => !isUnpublishedRelease(error) }),
    );
  const stage = input.stage(input.version).pipe(Effect.timeout(ANSWER_TIMEOUT));

  yield* online(fetchGatewayRelease({ ...release, refresh: false }));
  let answer = yield* stage;
  if (answer.reason === "hash") {
    yield* online(restorePinnedGateway(release));
    answer = yield* stage;
  } else if (answer.reason !== undefined && BROKEN_FILES.has(answer.reason)) {
    yield* online(fetchGatewayRelease({ ...release, refresh: true }));
    answer = yield* stage;
  }
  if (answer.reason !== undefined && !SETTLED.has(answer.reason)) {
    yield* Effect.logWarning("The gateway did not install this server's release", {
      reason: answer.reason,
    });
  }
});

/** What `GatewayLink` runs once a gateway that installs signed releases greets this server. */
export const makeGatewayUpdate = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const { document } = yield* ManagedPolicy.ManagedPolicy;
  const releaseBaseUrl = yield* updateReleaseBaseUrl(document);
  const activation = yield* ServerActivation;
  const context = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner | HttpClient.HttpClient
  >();
  return (stage: GatewayUpdateInput["stage"]): Effect.Effect<void> =>
    Effect.gen(function* () {
      // This server may itself be on trial until then.
      if (activation !== undefined) yield* activation;
      if (managedUpdateRefusal(document) !== undefined) return;
      yield* updateGateway({ baseDir, version: packageJson.version, releaseBaseUrl, stage });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not hand this server's release to the gateway", { cause }),
      ),
      Effect.provide(context),
    );
});
