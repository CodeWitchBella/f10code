import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as WorkflowAgentLinks from "./WorkflowAgentLinks.ts";
import { input, peer } from "./WorkflowAgentLinks.test.ts";

// A linked environment that predates VM threads would drop the isolation and use its host.
it.effect("does not ask another environment for a VM thread", () =>
  Effect.gen(function* () {
    const there = peer({});
    const error = yield* Effect.provide(
      Effect.flatMap(WorkflowAgentLinks.make, (links) =>
        links.start(
          {
            ...input,
            launch: { workspace: { type: "worktree", baseRef: "main", isolation: "vm" } },
          },
          "env-b",
          "workflow:k",
          EnvironmentId.make("env-a"),
        ),
      ),
      there.layer,
    ).pipe(Effect.flip);
    assert.match(error.reason, /VM threads start in this environment only/);
    assert.deepStrictEqual(there.calls, []);
  }),
);
