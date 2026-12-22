import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../config.ts";

// Defined in every server bundle (apps/server/vite.config.ts).
declare const __F10_SERVER_BUNDLE__: true | undefined;

/**
 * The provider instance whose VM threads a dev server answers from recordings. A home a dev server
 * used can be opened by a packaged one, which drops the instance, so its threads reach no provider.
 */
export const VM_REPLAY_INSTANCE_ID = ProviderInstanceId.make("vmReplay");

/** The replay, on dev servers run from source; undefined everywhere else. */
export const loadVmReplay = Effect.gen(function* () {
  if (typeof __F10_SERVER_BUNDLE__ === "undefined") {
    if ((yield* ServerConfig.ServerConfig).devUrl === undefined) return undefined;
    return yield* Effect.promise(() => import("../../scripts/vm-replay/replay.ts"));
  }
  return undefined;
}).pipe(Effect.withSpan("vmReplay.load"));
