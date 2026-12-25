import { expect, it } from "vite-plus/test";

import { scheduledTaskBranch } from "./scheduledTaskWorktree.ts";

const ref = (name: string, isDefault = false) => ({ name, isDefault });

it("keeps a picked branch and otherwise uses the project's default branch", () => {
  expect(scheduledTaskBranch(" release ", [ref("master", true)])).toBe("release");
  expect(scheduledTaskBranch("feat\u00a0", [ref("main", true)])).toBe("feat\u00a0");
  expect(scheduledTaskBranch("\u00a0", [ref("main", true)])).toBe("\u00a0");
  expect(scheduledTaskBranch("", [ref("feature"), ref("master", true)])).toBe("master");
  expect(scheduledTaskBranch(" ", [ref("origin/develop", true)])).toBe("origin/develop");
});
