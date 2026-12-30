import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
// Loaded up front, so the panel's lazy import resolves without waiting on a transform.
import "~/components/files/FilePreviewPanel";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  answerRpc,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// These come first: the app keeps the project's branches, which the other tests don't answer.
/** An empty thread as the server makes one for an opened folder, and the launches its sends ask for. */
async function openEmptyThread(name: string) {
  await page.viewport(1280, 900);
  const thread = {
    ...threadWithHistory(name, 0),
    title: "New thread",
    createdBy: "system" as const,
    creationSource: "server" as const,
  };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [CODEX_PROVIDER], acceptCommands: true }),
  );
  const launches: Array<unknown> = [];
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
      launches.push(input);
      return Effect.never;
    }),
  );
  stack.use(
    answerRpc(WS_METHODS.vcsListRefs, () =>
      Effect.succeed({
        refs: ["main", "feature"].map((ref) => ({
          name: ref,
          current: false,
          isDefault: ref === "main",
          worktreePath: null,
        })),
        isRepo: true,
        hasPrimaryRemote: true,
        nextCursor: null,
        totalCount: 2,
      }),
    ),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  const disposables = stack.move();
  return { launches, [Symbol.asyncDispose]: () => disposables.disposeAsync() };
}

it("an empty thread's first message starts it in a VM on a new branch from the default one", async () => {
  await using app = await openEmptyThread("vm-empty");
  await expect.element(page.getByRole("combobox", { name: "Branch: From main" })).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("hello{Enter}");
  await expect.poll(() => app.launches).toHaveLength(1);
  expect(app.launches[0]).toMatchObject({
    threadId: "vm-empty",
    reuseExistingThread: true,
    // Nobody chose a workspace, so it's the default one and not the branch the thread records.
    workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
  });
});

it("an empty thread's first message starts its VM on the branch picked for it", async () => {
  await using app = await openEmptyThread("vm-picked-branch");
  await page.getByRole("button", { name: "Run context: New branch" }).click();
  await page.getByRole("menuitemradio", { name: "Existing branch" }).click();
  await page.getByRole("combobox", { name: "Branch: main" }).click();
  await page.getByRole("option", { name: "feature" }).click();
  await expect.element(page.getByRole("combobox", { name: "Branch: feature" })).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("hello{Enter}");
  await expect.poll(() => app.launches).toHaveLength(1);
  expect(app.launches[0]).toMatchObject({
    threadId: "vm-picked-branch",
    reuseExistingThread: true,
    workspaceStrategy: { type: "root", branch: "feature", isolation: "vm" },
  });
});

async function openReadme(isolation: "vm" | undefined) {
  await page.viewport(1600, 1000);
  const thread = { ...threadWithHistory("vm-files", 1), isolation };
  const environment = installFakeEnvironment([thread]);
  // The folders the panel asks the server to read. The project's own scripts (t3.json) stay the host's.
  const folders = new Set<string>();
  const answers = [WS_METHODS.projectsReadFile, WS_METHODS.projectsListEntries].map((method) =>
    answerRpc(method, (input: { readonly cwd: string; readonly relativePath?: string }) => {
      if (input.relativePath !== "t3.json") folders.add(input.cwd);
      return Effect.never;
    }),
  );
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
    folders,
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      for (const answer of answers) answer[Symbol.dispose]();
      environment[Symbol.dispose]();
    },
  };
}

it("a file opened in a host thread reads the project's checkout", async () => {
  await using app = await openReadme(undefined);
  await expect.poll(() => [...app.folders]).toEqual(["/workspace/render"]);
});

// The project root is the host's checkout; a VM thread's files are read in its guest.
it("a file opened in a VM thread reads its guest, not a host folder", async () => {
  await using app = await openReadme("vm");
  await expect.poll(() => [...app.folders]).toEqual(["vm-thread:vm-files"]);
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

it("copies a draft's folder reference as the guest workspace its thread will have", async () => {
  const copied: Array<string> = [];
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => {
    copied.push(text);
  });
  using _environment = installFakeEnvironment([]);
  using _entries = answerRpc(WS_METHODS.projectsListEntries, () => Effect.never);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-copy-reference");
  const threadId = ThreadId.make("thread-copy-reference");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, threadId), "files");
  await userEvent.keyboard("{Control>}{Shift>}c{/Shift}{/Control}");
  await expect.poll(() => copied).toEqual(["/workspace"]);
});

// The host has a file at every path the guest names, so any host call would find the wrong one.
it.each([
  { isolation: "vm" as const, reachesHost: false },
  { isolation: undefined, reachesHost: true },
])("a reply's file links reach the host only in a host thread ($isolation)", async (scenario) => {
  await page.viewport(1600, 1000);
  const base = threadWithHistory("vm-links", 1);
  const thread = {
    ...base,
    isolation: scenario.isolation,
    items: base.items.map((item) =>
      item.type === "assistant_message"
        ? {
            ...item,
            text: "See [main](src/main.ts:7), ![shot](shot.png), `/etc/hosts.txt` and `App.app`.",
          }
        : item,
    ),
  };
  using _environment = installFakeEnvironment([thread], { availableEditors: ["cursor"] });
  const hostCalls: Array<string> = [];
  const read: Array<unknown> = [];
  const record = (name: string, answer?: unknown) => () => {
    hostCalls.push(name);
    return answer === undefined ? Effect.never : Effect.succeed(answer);
  };
  using _metadata = answerRpc(
    WS_METHODS.filesystemGetMetadata,
    record("metadata", { entries: [{ kind: "file" }] }),
  );
  using _assets = answerRpc(
    WS_METHODS.assetsCreateUrl,
    (input: { readonly resource: { readonly _tag: string } }) => {
      if (input.resource._tag !== "vm-workspace-file") hostCalls.push("asset");
      return Effect.never;
    },
  );
  using _editor = answerRpc(WS_METHODS.shellOpenInEditor, record("editor"));
  using _search = answerRpc(WS_METHODS.projectsSearchEntries, (input: { readonly cwd: string }) => {
    if (!input.cwd.startsWith("vm-thread:")) hostCalls.push("search");
    return Effect.succeed({ entries: [], truncated: false });
  });
  using _read = answerRpc(WS_METHODS.projectsReadFile, (input: { relativePath: string }) => {
    if (input.relativePath !== "t3.json") read.push(input);
    return Effect.never;
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/vm-links`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });

  // The dialog a file opens in outlives the page.
  const closeFile = async () => {
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  };
  await page.getByRole("link", { name: "main" }).click();
  await expect
    .poll(() => read)
    .toContainEqual(
      expect.objectContaining({
        cwd: scenario.reachesHost ? "/workspace/render" : "vm-thread:vm-links",
        relativePath: "src/main.ts",
      }),
    );
  await closeFile();
  if (scenario.reachesHost) {
    await expect.poll(() => new Set(hostCalls)).toEqual(new Set(["metadata", "asset"]));
    return;
  }
  // A guest file outside its workspace, or an image, opens nothing on the host either.
  await page.getByRole("button", { name: /hosts\.txt/ }).hover();
  await page.getByRole("link", { name: /shot\.png/ }).click();
  await expect
    .poll(() => read)
    .toContainEqual(
      expect.objectContaining({ cwd: "vm-thread:vm-links", relativePath: "shot.png" }),
    );
  await closeFile();
  expect(hostCalls).toEqual([]);
});
