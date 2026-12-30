import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts/server";
import {
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHECKSUMS_FILE,
  releaseAssetUrl,
  updateFeedFileName,
  updateFeedVersion,
} from "@t3tools/shared/cliRelease";
import { PRODUCT_NAME, RELEASE_FEED_URL } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

const isVersion = Schema.is(
  Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)),
);
const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

/**
 * F10 Code answers from its release feed rather than npm, whose `t3` is upstream's: a server must
 * never be sent to a release this fork did not publish.
 */
export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const feedUrl =
    (yield* HostProcess.Environment)[CLI_RELEASE_BASE_URL_ENV]?.trim() || RELEASE_FEED_URL;
  const unreachable = new ServerNpmReleaseError({
    reason: `${PRODUCT_NAME}'s release feed could not be reached.`,
  });
  const fetchText = Effect.fn("NpmRelease.fetchText")(
    function* (url: string) {
      const response = yield* http.get(url);
      if (response.status === 404) return Option.none<string>();
      if (response.status < 200 || response.status >= 300) return yield* unreachable;
      return Option.some(yield* response.text);
    },
    Effect.timeout(Duration.seconds(15)),
    Effect.mapError(() => unreachable),
  );
  const cache = yield* Cache.makeWith(
    Effect.fn("NpmRelease.lookup")(function* (
      spec: string,
    ): Effect.fn.Return<ServerNpmRelease | null, ServerNpmReleaseError> {
      if (spec !== "latest" && spec !== "nightly") {
        const checksums = yield* fetchText(
          releaseAssetUrl(feedUrl, `v${spec}`, CLI_RELEASE_CHECKSUMS_FILE),
        );
        return Option.isNone(checksums) ? null : { version: spec };
      }
      const feed = yield* fetchText(
        releaseAssetUrl(feedUrl, updateFeedFileName(spec, platform, arch)),
      );
      if (Option.isNone(feed)) return null;
      const version = updateFeedVersion(feed.value);
      if (!isVersion(version)) {
        return yield* new ServerNpmReleaseError({
          reason: `${PRODUCT_NAME}'s release feed returned invalid release metadata.`,
        });
      }
      const databaseMigration = /^databaseMigration:\s*(\d+)\s*$/m.exec(feed.value)?.[1];
      return databaseMigration === undefined
        ? { version }
        : { version, databaseMigration: Number(databaseMigration) };
    }),
    {
      capacity: 32,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make());
