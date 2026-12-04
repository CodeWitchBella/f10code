import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  scheduledTaskWorkspaceMode,
  scheduledTaskWorkspaceStrategy,
  scheduledTaskWorktreeBaseRef,
} from "./scheduledTaskWorktree.ts";

const ref = (name: string, isDefault = false) => ({ name, isDefault });

it("keeps a picked base and otherwise uses the project's default branch", () => {
  expect(scheduledTaskWorktreeBaseRef(" release ", [ref("master", true)])).toBe("release");
  expect(scheduledTaskWorktreeBaseRef("feat\u00a0", [ref("main", true)])).toBe("feat\u00a0");
  expect(scheduledTaskWorktreeBaseRef("\u00a0", [ref("main", true)])).toBe("\u00a0");
  expect(scheduledTaskWorktreeBaseRef("", [ref("feature"), ref("master", true)])).toBe("master");
  expect(scheduledTaskWorktreeBaseRef(" ", [ref("origin/develop", true)])).toBe("origin/develop");
});

it("falls back to main, then master, when no ref is marked default", () => {
  expect(scheduledTaskWorktreeBaseRef("", [ref("feature"), ref("master")])).toBe("master");
  expect(scheduledTaskWorktreeBaseRef("", [ref("origin/master")])).toBe("origin/master");
  expect(scheduledTaskWorktreeBaseRef("", [ref("master"), ref("main")])).toBe("main");
  expect(scheduledTaskWorktreeBaseRef("", [])).toBe("main");
});

it.each([
  { type: "root" },
  { type: "existing_worktree", worktreePath: "/home/user/acme-app-review" },
  { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
  // A VM task re-saved from an editor must stay a VM task, never quietly run on the host.
  { type: "worktree", baseRef: "main", startFromOrigin: false, isolation: "vm" },
] satisfies ReadonlyArray<OrchestrationV2ThreadLaunchWorkspaceStrategy>)(
  "an editor saves %j back unchanged",
  (strategy) => {
    expect(
      scheduledTaskWorkspaceStrategy({
        mode: scheduledTaskWorkspaceMode(strategy),
        baseRef: strategy.type === "worktree" ? strategy.baseRef : "main",
        startFromOrigin: strategy.type === "worktree" ? strategy.startFromOrigin === true : true,
        worktreePath: strategy.type === "existing_worktree" ? ` ${strategy.worktreePath} ` : "",
      }),
    ).toEqual(strategy);
  },
);
