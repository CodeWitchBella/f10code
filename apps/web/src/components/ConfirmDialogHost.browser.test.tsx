import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../test/render";
import { confirmDialogsFor } from "../confirmDialog";
import { ConfirmDialogHost } from "./ConfirmDialogHost";

it("starts waiting again when a page takes the focus, and gives it back to Cancel", async () => {
  await using screen = await render(
    <>
      <iframe
        title="page"
        sandbox="allow-scripts"
        srcDoc="<input><script>addEventListener('message', () => document.querySelector('input').focus())</script>"
      />
      <ConfirmDialogHost />
    </>,
  );
  const frame = screen.container.querySelector("iframe")!;
  const answer = confirmDialogsFor(window).request("Allow it?", { afterClicks: true });
  const confirm = page.getByRole("button", { name: "Confirm" });
  await expect.element(confirm).toBeDisabled();
  await expect.element(confirm).toBeEnabled();

  frame.contentWindow!.postMessage("focus", "*");
  await expect.element(confirm).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(await answer).toBe(false);
});
