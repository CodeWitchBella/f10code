import { createMemoryHistory } from "@tanstack/react-router";
import { ORCHESTRATION_V2_WS_METHODS, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  answerRpc,
  dispatchedCommands,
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

async function openBootstrapThread(codex: Record<string, unknown>, name = "thread-bootstrap") {
  await page.viewport(1280, 900);
  const thread = {
    ...threadWithHistory(name, 0),
    title: "New thread",
    createdBy: "system" as const,
    creationSource: "server" as const,
  };
  const environment = installFakeEnvironment([thread], {
    providers: [codex, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  const branches = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [
        { name: "main", current: false, isDefault: true, worktreePath: null },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
      ],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 2,
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false });
  return {
    [Symbol.asyncDispose]: async () => {
      await app[Symbol.asyncDispose]();
      branches[Symbol.dispose]();
      environment[Symbol.dispose]();
    },
  };
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  const launches: unknown[] = [];
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
    launches.push(input);
    return Effect.never;
  });
  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByRole("combobox", { name: "Branch: From main" })).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  expect(launches[0]).toMatchObject({
    modelSelection: { instanceId: CLAUDE_PROVIDER.instanceId },
    // Nobody chose a workspace, so it's the default one and not the branch the thread records.
    threadId: "thread-bootstrap",
    reuseExistingThread: true,
    workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
  });
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
});

it("the first message puts the empty thread's VM on the branch picked for it", async () => {
  await using _app = await openBootstrapThread(CODEX_PROVIDER, "thread-picked-branch");
  const launches: unknown[] = [];
  using _launch = answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
    launches.push(input);
    return Effect.never;
  });
  await page.getByRole("button", { name: "Run context: New branch" }).click();
  await page.getByRole("menuitemradio", { name: "Existing branch" }).click();
  await page.getByRole("combobox", { name: "Branch: main" }).click();
  await page.getByRole("option", { name: "feature" }).click();
  await expect.element(page.getByRole("combobox", { name: "Branch: feature" })).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() => expect(launches).toHaveLength(1));
  expect(launches[0]).toMatchObject({
    threadId: "thread-picked-branch",
    reuseExistingThread: true,
    workspaceStrategy: { type: "root", branch: "feature", isolation: "vm" },
  });
  expect(dispatchedCommands()).not.toContainEqual(
    expect.objectContaining({ type: "thread.metadata.update", branch: "feature" }),
  );
});
