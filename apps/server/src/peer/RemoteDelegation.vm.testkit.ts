// oxlint-disable effecttsgo/global-json-in-effect -- test cases, as in the *.test.ts files the tsconfig exempts.
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { linkTo } from "./PeerLinks.testkit.ts";
import { box, makeBoxThread, makeLaptop, seedParent, serveBox } from "./RemoteDelegation.test.ts";

it.effect("refuses vm isolation for a task there before launching anything", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const thread = yield* makeBoxThread;
      const b = yield* serveBox(thread);
      const offers = yield* SubscriptionRef.make<
        ReadonlyArray<ProviderContinuationRequests.ProviderContinuationRequest>
      >([]);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const a = yield* makeLaptop(database, offers);
      yield* linkTo(a.links, b, "auto");
      yield* seedParent(a);

      const result = yield* a.call("delegate_task", {
        task: "Run the suite on the box.",
        target: { environmentId: box.environmentId },
        isolation: "vm",
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("isolation");
      expect(yield* Ref.get(thread.launched)).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
