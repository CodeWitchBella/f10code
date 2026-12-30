import { expect, it } from "@effect/vitest";
import { ServerNpmReleaseError } from "@t3tools/contracts/server";
import { RELEASE_FEED_URL } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as NpmRelease from "./npmRelease.ts";

const version = "0.1.14-f10.900";

/** The release lookup against a fake feed; `respond` answers each request URL. */
const makeService = (
  respond: (url: string) => Response | "stall",
  environment: Record<string, string> = {},
) => {
  const urls: string[] = [];
  return NpmRelease.make().pipe(
    Effect.map((service) => ({ service, urls })),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        urls.push(request.url);
        const response = respond(request.url);
        return response === "stall"
          ? Effect.never
          : Effect.succeed(HttpClientResponse.fromWeb(request, response));
      }),
    ),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Architecture, "x64"),
    Effect.provideService(HostProcess.Environment, environment),
  );
};

it.effect("reads latest from the feed's latest-linux.yml and caches it for a minute", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService(
      () => new Response(`version: ${version}\nfiles: []\n`),
    );
    expect(yield* service.get({ spec: "latest" })).toEqual({ version });
    expect(yield* service.get({ spec: "latest" })).toEqual({ version });
    expect(urls).toEqual([`${RELEASE_FEED_URL}/latest-linux.yml`]);
    yield* TestClock.adjust("1 minute");
    expect(yield* service.get({ spec: "latest" })).toEqual({ version });
    expect(urls).toHaveLength(2);
  }),
);

it.effect("reads the feed T3CODE_RELEASE_BASE_URL names", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService(() => new Response(`version: '${version}'\n`), {
      T3CODE_RELEASE_BASE_URL: "http://127.0.0.1:48231/releases",
    });
    expect(yield* service.get({ spec: "latest" })).toEqual({ version });
    expect(urls).toEqual(["http://127.0.0.1:48231/releases/latest-linux.yml"]);
  }),
);

it.effect("reads nightly and its database migration from the feed's nightly-linux.yml", () =>
  Effect.gen(function* () {
    const nightly = "0.1.14-nightly.20261209.900";
    const { service, urls } = yield* makeService(
      () => new Response(`version: ${nightly}\nfiles: []\ndatabaseMigration: 133\n`),
    );
    expect(yield* service.get({ spec: "nightly" })).toEqual({
      version: nightly,
      databaseMigration: 133,
    });
    expect(urls).toEqual([`${RELEASE_FEED_URL}/nightly-linux.yml`]);
  }),
);

it.effect("finds an exact version by its checksums, and a 404 means unpublished", () =>
  Effect.gen(function* () {
    const { service, urls } = yield* makeService((url) =>
      url.includes(`/v${version}/`) ? new Response("") : new Response("", { status: 404 }),
    );
    expect(yield* service.get({ spec: version })).toEqual({ version });
    expect(yield* service.get({ spec: "9.9.9" })).toBeNull();
    expect(urls).toEqual([
      `${RELEASE_FEED_URL}/v${version}/SHA256SUMS`,
      `${RELEASE_FEED_URL}/v9.9.9/SHA256SUMS`,
    ]);
  }),
);

it.effect("retries a failed lookup instead of caching the failure", () =>
  Effect.gen(function* () {
    let calls = 0;
    const { service } = yield* makeService(() => {
      calls += 1;
      return calls === 1
        ? new Response("", { status: 503 })
        : new Response(`version: ${version}\n`);
    });
    const first = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(first)).toBe(true);
    expect(yield* service.get({ spec: "latest" })).toEqual({ version });
    expect(calls).toBe(2);
  }),
);

it.effect("treats a missing feed as no release", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService(() => new Response("", { status: 404 }));
    expect(yield* service.get({ spec: "latest" })).toBeNull();
  }),
);

it.effect.each([
  { name: "a server error", respond: () => new Response("", { status: 503 }) },
  { name: "a feed without a version", respond: () => new Response("files: []\n") },
])("reports $name as a failed lookup rather than an unpublished release", ({ respond }) =>
  Effect.gen(function* () {
    const { service } = yield* makeService(respond);
    const found = yield* service.get({ spec: "latest" }).pipe(Effect.result);
    expect(Result.isFailure(found)).toBe(true);
    if (Result.isFailure(found)) expect(found.failure).toBeInstanceOf(ServerNpmReleaseError);
  }),
);

it.effect("gives up on a feed that stalls", () =>
  Effect.gen(function* () {
    const { service } = yield* makeService(() => "stall");
    const stalled = yield* service.get({ spec: "latest" }).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust("15 seconds");
    expect(Result.isFailure(yield* Fiber.join(stalled))).toBe(true);
  }),
);

it.effect.each(["--registry=https://example.com"])(
  "rejects invalid release specs before any request: %s",
  (spec) =>
    Effect.gen(function* () {
      const { service, urls } = yield* makeService(() => new Response(""));
      expect(Result.isFailure(yield* service.get({ spec }).pipe(Effect.result))).toBe(true);
      expect(urls).toEqual([]);
    }),
);
