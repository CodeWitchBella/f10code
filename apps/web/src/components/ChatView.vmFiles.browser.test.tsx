import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
// Loaded up front, so the panel's lazy import resolves without waiting on a transform.
import "~/components/files/FilePreviewPanel";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});
vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));
// Shows the folder the panel would read files from.
vi.mock("~/components/files/FilePreviewPanel", () => ({
  default: (props: { readonly cwd: string }) => <p>Reads files under {props.cwd}</p>,
}));

async function openReadme(isolation: "vm" | undefined) {
  await page.viewport(1600, 1000);
  const thread = { ...threadWithHistory("vm-files", 1), ...(isolation ? { isolation } : {}) };
  const environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/vm-files`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("Answer 0 for vm-files.")).toBeVisible();
  useRightPanelStore.getState().openFile(scopeThreadRef(ENVIRONMENT_ID, thread.id), "README.md");
  return {
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("a file opened in a host thread reads the project's checkout", async () => {
  await using _app = await openReadme(undefined);
  await expect.element(page.getByText("Reads files under /workspace/render")).toBeVisible();
});

// The project root is the host's checkout; a VM thread's files are read in its guest.
it("a file opened in a VM thread reads its guest, not a host folder", async () => {
  await using _app = await openReadme("vm");
  await expect.element(page.getByText("Reads files under vm-thread:vm-files")).toBeVisible();
  expect(document.body.textContent).not.toContain("Reads files under /");
});

it("copies a VM thread's folder reference as its guest workspace, not the host checkout", async () => {
  const copied: Array<string> = [];
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
    copied.push(text);
  });
  await using _app = await openReadme("vm");
  useRightPanelStore
    .getState()
    .open(scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("vm-files")), "files");
  await userEvent.keyboard("{Control>}{Shift>}c{/Shift}{/Control}");
  await expect.poll(() => copied).toEqual(["/workspace"]);
});
