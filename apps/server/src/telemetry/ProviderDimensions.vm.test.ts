import { expect, it } from "@effect/vitest";

import { handoffSettings } from "./ProviderDimensions.ts";

it("records VM launches as their own kind", () => {
  expect(handoffSettings("delegate_task", { isolation: "vm" }, undefined)).toMatchObject({
    isolation: "vm",
  });
  expect(handoffSettings("delegate_task", { isolation: "/tmp" }, undefined)).toMatchObject({
    isolation: "shared",
  });
  expect(
    handoffSettings(
      "t3_thread_launch",
      { workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" } },
      {},
    ),
  ).toEqual({ targetChosen: false, workspace: "vm" });
});
