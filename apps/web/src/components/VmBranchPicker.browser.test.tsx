import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { VcsRef } from "@t3tools/contracts/git";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  resolvedQueries: new Set<string>(),
  refreshVmBranches: vi.fn(),
}));
vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: () => mocks.refreshVmBranches,
}));

const REFS: VcsRef[] = ["develop", "main", "origin/main", "origin/feature/main-nav"].map(
  (name) => ({ name, current: false, isDefault: false, worktreePath: null }),
);

// Like the real hook, a pending query keeps showing the last answered query's refs.
vi.mock(import("../state/queries"), async (original) => ({
  ...(await original()),
  usePaginatedBranches: (target) => {
    const query = target.query ?? "";
    const resolved = mocks.resolvedQueries.has(query);
    const shownQuery = resolved ? query : [...mocks.resolvedQueries].at(-1);
    const refs =
      shownQuery === undefined ? [] : REFS.filter((ref) => ref.name.includes(shownQuery));
    return {
      data:
        shownQuery === undefined
          ? null
          : {
              refs,
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: null,
              totalCount: refs.length,
            },
      refs,
      error: null,
      isPending: !resolved,
      isLoadingFirstPage: !resolved,
      isFetchingNextPage: false,
      refresh: () => {},
      loadNext: () => {},
    };
  },
}));

import "~/index.css";
import { render } from "../../test/render";
import { VmBranchPicker } from "./VmBranchPicker";

function setup() {
  mocks.resolvedQueries = new Set([""]);
  mocks.refreshVmBranches.mockReset();
}

describe("VmBranchPicker", () => {
  it("does not offer a non-matching retained ref while a search is pending", async () => {
    setup();
    const onValueChange = vi.fn();
    const picker = () => (
      <VmBranchPicker
        environmentId={EnvironmentId.make("primary")}
        cwd="/repo"
        value=""
        onValueChange={onValueChange}
        envMode="worktree"
      />
    );
    await using screen = await render(picker());
    await userEvent.click(screen.getByRole("combobox"));
    await expect.element(page.getByRole("option", { name: "develop" })).toBeInTheDocument();

    await userEvent.type(page.getByPlaceholder("Search branches..."), "main");
    await screen.rerender(picker());

    await expect.element(page.getByRole("option", { name: "develop" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "main", exact: true }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("main");
  });
});
