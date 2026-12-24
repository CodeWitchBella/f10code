import { createMemoryHistory } from "@tanstack/react-router";
import { TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

// The socket is the only fake layer.
vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// The whole app's routes: the settings page clears the link's anchor once it has scrolled to it.
it("Allow host on a blocked-request notice opens the allowlist with the host filled in", async () => {
  const thread = threadWithHistory("thread-vm-blocked", 1);
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const notice: OrchestrationV2TurnItem = {
    id: TurnItemId.make("thread-vm-blocked-notice"),
    threadId: thread.id,
    runId: thread.runs[0]!.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 2,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "system_notice",
    level: "warning",
    message: "The VM network policy blocked a request to example.org.",
    networkBlocked: { hostname: "example.org" },
  };
  using _environment = installFakeEnvironment([{ ...thread, items: [...thread.items, notice] }], {
    vmAvailability: { available: true },
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await page
    .getByRole("button", { name: "Add example.org to this project's VM network allowlist" })
    .click();

  const input = page.getByRole("textbox", { name: "Host to allow" });
  await expect.element(input).toBeVisible();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/projects");
    expect(router.state.location.hash).toBe("");
  });
  expect(router.state.location.search).toMatchObject({ vmAllowHost: "example.org" });
  await expect.element(input).toHaveValue("example.org");
});
