import { describe, expect, it } from "vite-plus/test";

import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import { createMenu, deferred, position, state } from "./useThreadActionMenu.test.ts";

describe("thread menu permissions", () => {
  it.each(["stop-vm", "delete-vm"] as const)(
    "%s rechecks after the native menu closes",
    async (action) => {
      state.granted.add("secondary");
      const choice = deferred<ThreadActionMenuId | null>();
      state.show.mockReturnValue(choice.promise);
      createMenu().openMenu(position);
      state.granted.delete("secondary");
      choice.resolve(action);
      await state.completed.promise;
      expect(state.effects).toEqual([]);
    },
  );
});
