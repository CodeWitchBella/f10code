import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { resolveProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import * as ServerConfig from "../config.ts";

// Defined in every server bundle (apps/server/vite.config.ts).
declare const __F10_SERVER_BUNDLE__: true | undefined;

/**
 * The provider instance whose VM threads a dev server answers from recordings. A home a dev server
 * used can be opened by a packaged one, which drops the instance, so its threads reach no provider.
 */
export const VM_REPLAY_INSTANCE_ID = ProviderInstanceId.make("vmReplay");

/**
 * The replay's settings entry, which only lists it and turns it on or off. Its driver is no real
 * one: saved as `claudeAgent`, it would be a Claude account whose home is the user's `~/.claude`.
 */
export const savedVmReplay = (saved?: ProviderInstanceConfig): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("vmReplay"),
  displayName: "Replay in VM (dev)",
  enabled: saved === undefined || resolveProviderInstanceEnabled(saved),
});

/** The replay, on dev servers run from source; undefined everywhere else. */
export const loadVmReplay = Effect.gen(function* () {
  if (typeof __F10_SERVER_BUNDLE__ === "undefined") {
    if ((yield* ServerConfig.ServerConfig).devUrl === undefined) return undefined;
    return yield* Effect.promise(() => import("../../scripts/vm-replay/replay.ts"));
  }
  return undefined;
}).pipe(Effect.withSpan("vmReplay.load"));
