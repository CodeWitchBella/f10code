import { describe, expect, it } from "vite-plus/test";

import {
  fillNewTaskWorkspaceBranch,
  filterNewTaskBranches,
  resolveNewTaskWorkspaceSelection,
} from "./new-task-context-presentation";

describe("resolveNewTaskWorkspaceSelection", () => {
  const fallback = { mode: "worktree", branch: null, worktreePath: null } as const;

  it("has no new branch to make in a project that is no repository", () => {
    expect(
      resolveNewTaskWorkspaceSelection({ selection: undefined, fallback, isGitRepo: false }),
    ).toEqual({ mode: "local", branch: null, worktreePath: null });
  });
});

describe("fillNewTaskWorkspaceBranch", () => {
  const base = {
    branches: [
      { name: "feature", isDefault: false },
      { name: "main", isDefault: true },
    ],
    defaultModeSettled: true,
  };

  it("takes the default branch in either mode, but only once the mode is known", () => {
    for (const mode of ["local", "worktree"] as const) {
      const selection = { mode, branch: null, worktreePath: null };
      expect(fillNewTaskWorkspaceBranch({ ...base, selection }).branch).toBe("main");
      expect(fillNewTaskWorkspaceBranch({ ...base, selection, defaultModeSettled: false })).toBe(
        selection,
      );
    }
  });

  it("keeps an explicit branch", () => {
    const selection = { mode: "worktree", branch: "release", worktreePath: null } as const;
    expect(fillNewTaskWorkspaceBranch({ ...base, selection })).toBe(selection);
  });
});

describe("filterNewTaskBranches", () => {
  it("finds a Greek branch when the uppercase query prefix ends in sigma", () => {
    for (const query of ["feature/ΟΣ", "feature/οσ"]) {
      expect(filterNewTaskBranches([{ name: "feature/ΟΣΑ" }], query)).toEqual([
        { name: "feature/ΟΣΑ" },
      ]);
    }
  });
});
