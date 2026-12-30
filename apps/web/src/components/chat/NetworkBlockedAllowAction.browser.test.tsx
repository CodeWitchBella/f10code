import { createMemoryHistory } from "@tanstack/react-router";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2NetworkBlocked,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { VmAccessChange, VmAccessView } from "@t3tools/contracts/vm";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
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

function threadWithNotice(networkBlocked: OrchestrationV2NetworkBlocked) {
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
    networkBlocked,
  };
  return { ...thread, items: [...thread.items, notice] };
}

// The whole app's routes: the settings page clears the link's anchor once it has scrolled to it.
it("Allow host on a blocked-request notice opens the allowlist with the host filled in", async () => {
  const thread = threadWithNotice({ hostname: "example.org" });
  using _environment = installFakeEnvironment([thread], {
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

const viewWith = (allowed: boolean): VmAccessView => ({
  forge: { value: "off", inherited: "off", source: "environment" },
  readableProjects: [],
  handedOver: [],
  network: [
    {
      entry: "*.example.org",
      on: true,
      inherited: true,
      source: "project",
      download: {},
    },
    ...(allowed
      ? [{ entry: "api.example.org", on: true, inherited: false, source: "thread" as const }]
      : []),
  ],
  credentials: [],
  mcpServers: [],
});

it("allows a refused upload at that host alone, once its question is answered", async () => {
  const thread = threadWithNotice({
    hostname: "api.example.org",
    method: "POST",
    reason: "download-only",
  });
  using _environment = installFakeEnvironment([thread], {
    vmAvailability: { available: true },
  });
  const changes: Array<VmAccessChange> = [];
  using _view = answerRpc(WS_METHODS.threadsGetVmAccess, () =>
    Effect.succeed(viewWith(changes.length > 0)),
  );
  using _update = answerRpc(
    WS_METHODS.threadsUpdateVmAccess,
    ({ change }: { readonly change: VmAccessChange }) => {
      changes.push(change);
      return Effect.succeed(viewWith(true));
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(/blocked a request to example\.org/)).toBeVisible();
  const allow = page.getByRole("button", {
    name: "Allow all requests to api.example.org in this thread",
  });
  await allow.click();
  const confirm = page.getByRole("alertdialog").getByRole("button", { name: "Confirm" });
  // A page can move the button under a double-click, so the clicks that opened this can't answer it.
  await expect.element(confirm).toBeDisabled();
  expect(changes).toEqual([]);
  await expect.element(confirm).toBeEnabled();
  (confirm.element() as HTMLElement).click();
  await expect.element(page.getByText("All requests allowed")).toBeVisible();
  expect(changes).toEqual([{ network: { "api.example.org": true } }]);
});
