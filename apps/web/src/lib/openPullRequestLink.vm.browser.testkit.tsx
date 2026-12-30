/* oxlint-disable t3code/no-untranslated-copy -- Test copy; the rule skips *.test files but not test cases kept in a testkit. */
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { expect, it } from "vite-plus/test";

import { render } from "../../test/render";
import { AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { useRightPanelStore } from "../rightPanelStore";
import type * as Harness from "./openPullRequestLink.browser.test.tsx";
import { useOpenChangeRequestLink } from "./openPullRequestLink";

export function openPullRequestLinkVmTests({
  commitUrl,
  setup,
  state,
  threadRef,
}: Pick<typeof Harness, "commitUrl" | "setup" | "state" | "threadRef">) {
  // A VM thread's commits are in its guest; the host checkout's diff would show another tree.
  it("leaves a VM thread's commit link to the browser instead of the host checkout's Diff pane", async () => {
    setup();
    const sha = "a".repeat(40);
    state.threadShells = {
      [scopedThreadKey(threadRef)]: { projectId: "project", worktreePath: null, isolation: "vm" },
    };
    state.preview.mockResolvedValue(
      AsyncResult.success({ sources: [{ kind: "commit", headRef: sha }] }),
    );
    let handled: boolean | undefined;
    function VmCommitLink() {
      const open = useOpenChangeRequestLink(threadRef);
      return (
        <a
          href={commitUrl}
          onClick={(event) => {
            handled = open(event, commitUrl);
            event.preventDefault();
          }}
        >
          Commit
        </a>
      );
    }
    await using screen = await render(
      <AppAtomRegistryProvider>
        <VmCommitLink />
      </AppAtomRegistryProvider>,
    );
    await screen.getByRole("link", { name: "Commit" }).click();
    expect(handled).toBe(false);
    expect(state.preview).not.toHaveBeenCalled();
    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)]).toBeUndefined();
  });
}
