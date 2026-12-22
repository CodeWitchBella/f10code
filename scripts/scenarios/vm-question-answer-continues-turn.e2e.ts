import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test("Answering a VM thread's question continues its turn", WEB, async ({ t3, app, screen }) => {
  const project = await t3.project("demo");
  const thread = await t3.thread({
    project,
    title: "Schema choice",
    messages: ["Ask me something"],
    model: "question",
    vm: true,
  });
  await t3.open(thread);
  const answer = screen.getByText("Strict schemas (Recommended)", { exact: true }).first();
  await answer.waitFor({ timeout: 60_000 });
  await app.screenshot("question");

  await answer.tap();
  await expect(screen.getByText("plan questions fixture complete")).toBeVisible();
  await expect(screen.getByRole("button", "Stop generation")).toBeHidden();
  await app.screenshot("answered");
});
