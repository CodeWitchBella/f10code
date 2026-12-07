/* oxlint-disable t3code/no-untranslated-copy -- Test copy; the rule skips *.test files but not test cases kept in a testkit. */
import { describe, expect, it, vi } from "vite-plus/test";

import type * as Harness from "./MessagesTimeline.browser.test.tsx";

export function messagesTimelineVmTests({
  click,
  message,
  renderTimeline,
  setup,
}: Pick<typeof Harness, "click" | "message" | "renderTimeline" | "setup">) {
  describe("MessagesTimeline messages", () => {
    it("keeps Edit from here on show in a VM thread, disabled with the reason", async () => {
      setup();
      const onRevertToTurnCount = vi.fn();
      await using screen = await renderTimeline([message("Fix the parser")], {
        vmDisabledReason: "Not available in VM threads.",
        onRevertToTurnCount,
      });
      const edit = screen.button("Edit from here");
      expect(edit.getAttribute("aria-disabled")).toBe("true");
      await click(edit);
      expect(onRevertToTurnCount).not.toHaveBeenCalled();
    });
  });
}
