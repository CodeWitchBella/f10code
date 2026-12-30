#!/usr/bin/env node
// Writes the lists F10 Code reads between releases, which .github/workflows/f10-feeds.yml publishes
// to dl.f10code.app/feeds/: upstream's model manifest, with model-manifest-overrides.json applied,
// and LiteLLM's model prices, cut down to what usage pricing reads. A source that doesn't pass the
// server's own checks fails the run, which leaves the last good copy published.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { MODEL_MANIFEST_URL, MODEL_PRICES_URL } from "@t3tools/shared/distribution";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { decodeManifest } from "../src/provider/ModelManifest.ts";
import { parseRateTable } from "../src/usage/usagePricing.ts";
import manifestOverrides from "./model-manifest-overrides.json" with { type: "json" };

const UPSTREAM_MANIFEST =
  "https://raw.githubusercontent.com/pingdotgg/t3code/main/apps/server/src/provider/model-manifest.json";
const UPSTREAM_PRICES =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
/** LiteLLM lists thousands; far fewer means the file changed shape. */
const MIN_PRICED_MODELS = 1_000;

class FeedError extends Schema.TaggedError<FeedError>()("FeedError", { detail: Schema.String }) {
  override get message(): string {
    return this.detail;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON Merge Patch (RFC 7396): objects merge, null removes a key, anything else replaces. */
const mergePatch = (target: unknown, patch: unknown): unknown => {
  if (!isObject(patch)) return patch;
  const merged = new Map(Object.entries(isObject(target) ? target : {}));
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) merged.delete(key);
    else merged.set(key, mergePatch(merged.get(key), value));
  }
  return Object.fromEntries(merged);
};

const PRICE_FIELD =
  /^(?:input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)(?:_|$)/;

const trimPrices = (document: Readonly<Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(document).flatMap(([model, entry]) => {
      if (!isObject(entry)) return [];
      const fields: Record<string, unknown> = Object.fromEntries(
        Object.entries(entry).filter(([field]) => PRICE_FIELD.test(field)),
      );
      if (typeof entry["alias_of"] === "string") fields["alias_of"] = entry["alias_of"];
      if (Object.keys(fields).length === 0) return [];
      const specific = entry["provider_specific_entry"];
      if (isObject(specific) && "fast" in specific)
        fields["provider_specific_entry"] = { fast: specific["fast"] };
      return [[model, fields]];
    }),
  );

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const fetchJson = Effect.fn("feeds.fetchJson")(function* (url: string) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  return yield* client.get(url).pipe(
    Effect.flatMap((response) => response.json),
    Effect.retry({ times: 3, schedule: Schedule.exponential("2 seconds") }),
  );
});

const writeFeeds = Effect.fn("feeds.write")(function* (input: { readonly out: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const manifest = mergePatch(yield* fetchJson(UPSTREAM_MANIFEST), manifestOverrides);
  yield* decodeManifest(manifest);

  const document = yield* fetchJson(UPSTREAM_PRICES);
  if (!isObject(document)) return yield* new FeedError({ detail: "Prices are not an object" });
  const prices = trimPrices(document);
  const table = parseRateTable(prices);
  if (table.size < MIN_PRICED_MODELS)
    return yield* new FeedError({ detail: `Only ${table.size} models have prices` });
  if (!Equal.equals(table, parseRateTable(document)))
    return yield* new FeedError({ detail: "Trimming the prices changed what they price" });

  yield* fs.makeDirectory(input.out, { recursive: true });
  for (const [url, feed] of [
    [MODEL_MANIFEST_URL, manifest],
    [MODEL_PRICES_URL, prices],
  ] as const) {
    const file = path.join(input.out, path.basename(url));
    yield* fs.writeFileString(file, yield* encodeJson(feed));
    yield* Effect.log(`Wrote ${file}`);
  }
  yield* Effect.log(`${table.size} models have prices`);
});

const command = Command.make("f10-feeds", { out: Argument.String("out") }, writeFeeds).pipe(
  Command.withDescription("Write model-manifest.json and model-prices.json to a folder."),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
    NodeRuntime.runMain,
  );
}
