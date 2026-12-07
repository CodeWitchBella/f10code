import { RegistryContext } from "@effect/atom-react";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import DiffPanel from "./DiffPanel";
import type * as Harness from "./DiffPanel.browser.test.tsx";

export function diffPanelVmTests({ setup, state }: Pick<typeof Harness, "setup" | "state">) {
  // The project folder on the host is not a VM thread's checkout, and its inline comments would reach the guest.
  it("shows no host checkout diff for a VM thread", async () => {
    using context = setup(null);
    state.thread = { ...state.thread!, isolation: "vm" };
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel
          mode="embedded"
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText("Not available in VM threads.")).toBeVisible();
    expect(screen.getByRole("combobox", { name: /Change comparison target/ }).query()).toBeNull();
  });
}
