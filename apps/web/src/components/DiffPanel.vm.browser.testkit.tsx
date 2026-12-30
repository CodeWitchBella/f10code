import { RegistryContext } from "@effect/atom-react";
import { CheckpointRef, RunId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import DiffPanel from "./DiffPanel";
import type * as Harness from "./DiffPanel.browser.test.tsx";

export function diffPanelVmTests({ setup, state }: Pick<typeof Harness, "setup" | "state">) {
  // The host folder a VM thread falls back to is another tree, so only the guest's turn diffs show.
  it("shows a VM thread its latest turn diff and nothing from the host checkout", async () => {
    using context = setup(null);
    state.thread = { ...state.thread!, isolation: "vm", worktreePath: null };
    let hostReads = 0;
    const status = context.registry.get(state.status);
    state.status = Atom.readable(() => (hostReads++, status));
    const preview = context.registry.get(state.previews.get(null)!);
    state.previews.set(
      null,
      Atom.readable(() => (hostReads++, preview)),
    );
    state.checkpoints = [
      {
        runId: RunId.make("run-1"),
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("refs/t3/run-1"),
        status: "ready",
        files: [{ path: "guest.txt", kind: "modified", additions: 1, deletions: 0 }],
        assistantMessageId: null,
        completedAt: "2026-01-01T00:00:00Z",
      },
    ];
    state.checkpointDiff = {
      diff: "diff --git a/guest.txt b/guest.txt\n--- a/guest.txt\n+++ b/guest.txt\n@@ -0,0 +1 @@\n+from the guest\n",
    };
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const file = screen.getByText("guest.txt", { exact: true }).first();
    await expect.element(file).toBeVisible();
    await userEvent.click(file);
    expect(screen.getByRole("combobox", { name: /Change comparison target/ }).query()).toBeNull();
    expect(state.editorOpens).toEqual([]);
    expect(hostReads).toBe(0);
  });
}
