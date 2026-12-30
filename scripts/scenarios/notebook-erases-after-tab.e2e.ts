import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test("A notebook stream erases the old status after a tab", WEB, async ({ t3, app, screen }) => {
  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: { language_info: { name: "python" } },
    cells: [
      {
        id: "status",
        cell_type: "code",
        source: [],
        metadata: {},
        execution_count: 1,
        outputs: [
          {
            output_type: "stream",
            name: "stdout",
            text: "Step\twaiting\u001b[9G\u001b[Kdone",
          },
        ],
      },
    ],
  };
  await t3.project("demo");
  await t3.open();
  await t3.previewAttachment("results.ipynb", JSON.stringify(notebook));

  const output = screen.getByText(/^Step.*done$/);
  await output.waitFor();
  await app.screenshot("saved-notebook-status");
  expect(await output.textContent()).toMatch(/^Step\s+done$/);
});
