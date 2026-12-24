import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { expectTypedFailure, makeHarness, runHandoff } from "./WorktreeMcpService.test.ts";

describe("t3_worktree_handoff", () => {
  it.effect("refuses to hand a VM thread off to a host worktree", () => {
    const harness = makeHarness({ thread: { branch: "t3code/vm-thread", isolation: "vm" } });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(runHandoff(harness, { branch: "feature/host" }));
      expectTypedFailure(exit, { _tag: "WorktreeMcpFailure", code: "invalid_request" });
      expect(harness.createWorktree).not.toHaveBeenCalled();
      expect(harness.dispatch).not.toHaveBeenCalled();
    });
  });
});
