import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("connection registration", () => {
  it.effect("checking for writes keeps what another tab saves meanwhile", () =>
    Effect.gen(function* () {
      const openTab = Layer.build(Layer.fresh(ConnectionStorage.layer));
      const checking = yield* openTab;
      const saving = yield* openTab;
      // Opens both databases, so the two run in step below.
      for (const tab of [checking, saving]) {
        yield* Context.get(tab, Persistence.ConnectionTargetStore).listRemoved;
      }
      const environmentId = EnvironmentId.make("saved-by-another-tab");
      yield* Effect.all(
        [
          Context.get(saving, Persistence.ConnectionRegistrationStore).setPinned(
            environmentId,
            true,
          ),
          Context.get(checking, Persistence.ConnectionRegistrationStore).checkWritable,
        ],
        { concurrency: "unbounded" },
      );
      const reopened = yield* openTab;
      expect(yield* Context.get(reopened, Persistence.ConnectionTargetStore).listPinned).toEqual([
        environmentId,
      ]);
    }).pipe(Effect.scoped),
  );
});
