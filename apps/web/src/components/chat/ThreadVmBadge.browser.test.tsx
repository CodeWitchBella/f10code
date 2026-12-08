import { createMemoryHistory } from "@tanstack/react-router";
import { ThreadId, WS_METHODS, type VmState } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Stream from "effect/Stream";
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
  answerRpc,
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

it("names a VM without a disk Deleted when the server says so, Not created otherwise", async () => {
  // Its runs aren't what tells: a long thread's older runs may not be loaded.
  const deleted = { ...threadWithHistory("thread-vm-deleted", 1), isolation: "vm" as const };
  const fresh = { ...threadWithHistory("thread-vm-fresh", 1), isolation: "vm" as const };
  using _environment = installFakeEnvironment([deleted, fresh], {
    vmAvailability: { available: true },
  });
  using _vmState = answerRpc(
    WS_METHODS.subscribeVmState,
    ({ threadId }: { readonly threadId: ThreadId }) =>
      Stream.concat(
        Stream.succeed<VmState>(
          threadId === deleted.id ? { status: "absent", deleted: true } : { status: "absent" },
        ),
        Stream.never,
      ),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${deleted.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Answer 0 for thread-vm-deleted.")).toBeVisible();
  await expect.element(page.getByText("VM · Deleted", { exact: true })).toBeVisible();

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${fresh.id}` });
  await expect.element(page.getByText("VM · Not created", { exact: true })).toBeVisible();
});
