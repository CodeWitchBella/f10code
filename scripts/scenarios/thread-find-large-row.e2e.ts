import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Find highlights every visible match in a row with 200,000 matches",
  WEB,
  async ({ t3, app, screen, browser }) => {
    const project = await t3.project("find-proof");
    await t3.thread({ project, title: "Large row proof", messages: ["go"] });
    await t3.open();
    const thread = screen.getByRole("button", /^Large row proof,/);
    await expect(thread).toBeVisible({ timeout: 120_000 });
    await thread.tap();
    await expect(screen.getByText("first fixture turn complete", { exact: false })).toBeVisible();
    await browser.keyboard.press("Control+f");
    const find = screen.getByRole("searchbox", "Find in thread");
    await expect(find).toBeVisible();
    // A DOM fixture reaches the real highlight effect without a giant replay recording.
    await browser.evaluate(`(() => {
    const scope = [...document.querySelectorAll("[data-thread-find-text]")].find((element) =>
      element.textContent.includes("first fixture turn complete"),
    );
    if (!scope) throw new Error("The replayed response is not mounted");
    scope.textContent = "e x".repeat(200_000);
    Object.assign(scope.style, { maxHeight: "180px", overflow: "hidden" });
    return true;
  })()`);
    await find.fill("e");
    try {
      await expect
        .poll(() =>
          browser.evaluate<{ visible: number; missing: number }>(`(() => {
          const scope = [...document.querySelectorAll("[data-thread-find-text]")].find((element) =>
            element.textContent.startsWith("e xe x"),
          );
          const text = scope.firstChild;
          const painted = new Set(
            ["t3-thread-find", "t3-thread-find-active"].flatMap((name) =>
              [...(CSS.highlights.get(name) ?? [])]
                .filter((range) => range.startContainer === text)
                .map((range) => range.startOffset),
            ),
          );
          const { bottom } = scope.getBoundingClientRect();
          const range = document.createRange();
          let visible = 0;
          let missing = 0;
          for (let start = 0; start < text.length; start += 3) {
            range.setStart(text, start);
            range.setEnd(text, start + 1);
            if (range.getBoundingClientRect().top >= bottom) break;
            visible++;
            if (!painted.has(start)) missing++;
          }
          return { visible: Math.min(visible, 100), missing };
        })()`),
        )
        .toEqual({ visible: 100, missing: 0 });
    } finally {
      await app.screenshot("large-row-find");
    }
  },
);
