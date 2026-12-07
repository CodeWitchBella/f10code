import { describe, expect, it } from "vite-plus/test";

import { useNewThreadHandler } from "./useHandleNewThread";
import { testState } from "./useHandleNewThread.test.ts";

describe.each([
  ["new", null],
  [
    "reusable",
    {
      draftId: "draft-existing",
      environmentId: "environment-ssh",
      promotedTo: null,
      threadId: "thread-existing",
    },
  ],
])("useNewThreadHandler with a %s draft", (_, draft) => {
  it("keeps the VM choice of a background send for the fresh draft", async () => {
    testState.reset(draft);
    const opened = await useNewThreadHandler()(
      { environmentId: "environment-ssh", projectId: "project-remote" } as never,
      { envMode: "worktree", branch: "main", startFromOrigin: false, isolation: "vm" },
    );

    expect(testState.draftStore.setDraftThreadContext).toHaveBeenCalledWith(
      opened?.draftId,
      expect.objectContaining({ isolation: "vm" }),
    );
  });
});
