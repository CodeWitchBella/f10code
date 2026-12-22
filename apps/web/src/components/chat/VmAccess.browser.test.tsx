import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS, type VmState } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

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

const NOTE = "Applies inside this thread's VM, cut off from your files, logins, and network.";

async function openPermissions() {
  const picker = document.querySelector<HTMLElement>("[data-chat-provider-model-picker]");
  if (!picker) throw new Error("composer model picker trigger missing");
  await userEvent.click(picker);
  const trigger = page.getByRole("button", { name: /^Permissions: / });
  await trigger.click();
  await expect
    .element(page.getByText("Allow commands and edits without prompts.").last())
    .toBeVisible();
  return trigger;
}

it("marks the permissions picker of a VM thread, and of no other", async () => {
  const vm = { ...threadWithHistory("thread-vm", 1), isolation: "vm" as const };
  const host = threadWithHistory("thread-host", 1);
  using _environment = installFakeEnvironment([vm, host], { vmAvailability: { available: true } });
  using _vmState = answerRpc(WS_METHODS.subscribeVmState, () =>
    Stream.concat(Stream.succeed<VmState>({ status: "running" }), Stream.never),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${vm.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });

  await expect.element(page.getByText("Answer 0 for thread-vm.")).toBeVisible();
  const vmTrigger = await openPermissions();
  await expect.element(vmTrigger).toHaveTextContent("Full access · VM");
  await expect.element(page.getByText(NOTE)).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("{Escape}");

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${host.id}` });
  await expect.element(page.getByText("Answer 0 for thread-host.")).toBeVisible();
  const hostTrigger = await openPermissions();
  await expect.element(hostTrigger).toHaveTextContent("Full access");
  await expect.element(hostTrigger).not.toHaveTextContent("VM");
  await expect.element(page.getByText(NOTE)).not.toBeInTheDocument();
});

it("offers no other thread or project to mention in a VM thread", async () => {
  const vm = { ...threadWithHistory("render-vm", 1), isolation: "vm" as const };
  const host = threadWithHistory("render-host", 1);
  using _environment = installFakeEnvironment([vm, host], { vmAvailability: { available: true } });
  using _vmState = answerRpc(WS_METHODS.subscribeVmState, () =>
    Stream.concat(Stream.succeed<VmState>({ status: "running" }), Stream.never),
  );
  using _entries = answerRpc(WS_METHODS.projectsSearchEntries, () =>
    Effect.succeed({ entries: [{ path: "readme.md", kind: "file" }], truncated: false }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${vm.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const mention = async (answer: string) => {
    await expect.element(page.getByText(answer)).toBeVisible();
    await userEvent.click(page.getByTestId("composer-editor"));
    // Matches the file, the project "render" and both threads' titles.
    await userEvent.keyboard("@re");
    await expect.element(page.getByRole("option", { name: /readme\.md/ })).toBeVisible();
  };
  const project = page.getByRole("option", { name: /^render/ });

  await mention("Answer 0 for render-vm.");
  await expect
    .element(page.getByRole("option", { name: /Thread render-host/ }))
    .not.toBeInTheDocument();
  await expect.element(project).not.toBeInTheDocument();

  await router.navigate({ href: `/${ENVIRONMENT_ID}/${host.id}` });
  await mention("Answer 0 for render-host.");
  await expect.element(page.getByRole("option", { name: /Thread render-vm/ })).toBeVisible();
  await expect.element(project).toBeVisible();
});
