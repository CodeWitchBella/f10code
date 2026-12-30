import { createMemoryHistory } from "@tanstack/react-router";
import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type { VmState } from "@t3tools/contracts/vm";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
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
  const vm = threadWithHistory("thread-vm", 1);
  const host = { ...threadWithHistory("thread-host", 1), isolation: undefined };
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
  const vm = threadWithHistory("render-vm", 1);
  const host = { ...threadWithHistory("render-host", 1), isolation: undefined };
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

/** What a page can write to have its reader's app load an address with no click. */
const LEAKS = [
  "![markdown](https://img.leak.example/a.png?secret)",
  "- ![in a list](//img.leak.example/list.png)",
  "[![linked](https://img.leak.example/thumb.png)](https://img.leak.example/full.png)",
  "![clip](https://img.leak.example/b.mp4) ![song](https://img.leak.example/c.mp3)",
  '<img src="https://img.leak.example/d.png" srcset="https://img.leak.example/2x.png 2x">',
  '<picture><source srcset="https://img.leak.example/dark.png" media="(prefers-color-scheme: dark)"><source srcset="https://img.leak.example/light.png" media="(prefers-color-scheme: light)"><img src="https://img.leak.example/e.png"></picture>',
  '<video src="https://img.leak.example/f.mp4" poster="https://img.leak.example/poster.png"></video>',
  '<audio src="https://img.leak.example/g.mp3"></audio><iframe src="https://img.leak.example/"></iframe>',
  '<div style="background: url(https://img.leak.example/css.png)" background="https://img.leak.example/bg.png">styled</div>',
  '<svg><image href="https://img.leak.example/svg.png"/></svg><input type="image" src="https://img.leak.example/i.png">',
  '<link rel="stylesheet" href="https://img.leak.example/x.css"><style>@import "https://img.leak.example/y.css";</style>',
  "$\\includegraphics{https://img.leak.example/math.png}$",
  "[a link](https://secret.leak.example/page) and https://secret.leak.example/bare",
  "| ![cell](https://img.leak.example/cell.png) |\n| --- |",
  "```mermaid\nflowchart LR\n  A[<img src='https://img.leak.example/m.png'>]\n```",
].join("\n\n");

/** Addresses of `host` that the page holds anywhere but in a link to click or text to copy. */
const loadsFrom = (host: string) => [
  ...[...document.querySelectorAll("*")].flatMap((element) =>
    [...element.attributes]
      .filter(
        ({ name, value }) =>
          value.includes(host) &&
          name !== "data-markdown-copy" &&
          name !== "aria-label" &&
          name !== "title" &&
          !(element.localName === "a" && name === "href"),
      )
      .map(({ name, value }) => `${element.localName}[${name}] ${value}`),
  ),
  ...performance
    .getEntriesByType("resource")
    .map(({ name }) => name)
    .filter((name) => name.includes(host)),
];

it("loads nothing a VM thread wrote from a host outside its allowlist until it is allowed", async () => {
  const written = (name: string) => {
    const thread = threadWithHistory(name, 1);
    const [question, answer] = thread.items;
    return {
      ...thread,
      items: [
        { ...question!, text: `Look at ![mine](https://img.leak.example/user.png)` },
        {
          ...answer!,
          id: TurnItemId.make(`${name}-tool`),
          type: "dynamic_tool",
          toolName: "browse",
          toolIcon: {
            _tag: "website",
            pageUrl: "https://img.leak.example/page",
            faviconUrl: "https://img.leak.example/tool.ico",
          },
          input: { url: "https://img.leak.example/page" },
          output: LEAKS,
        },
        { ...answer!, ordinal: 5, text: `Written by ${name}.\n\n${LEAKS}` },
      ] as typeof thread.items,
    };
  };
  const vm = written("leaky-vm");
  using _environment = installFakeEnvironment([vm], { vmAvailability: { available: true } });
  let vmState: VmState = { status: "running", allowlist: ["*.other.example"] };
  const watchers = new Set<Queue.Enqueue<VmState>>();
  using _vmState = answerRpc(WS_METHODS.subscribeVmState, () =>
    Stream.callback<VmState>((queue) =>
      Effect.sync(() => {
        watchers.add(queue);
        Queue.offerUnsafe(queue, vmState);
      }),
    ),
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
  await expect.element(page.getByText("Written by leaky-vm.")).toBeInTheDocument();
  // The tool call, with its icon.
  await page.getByRole("button", { name: /^Worked for/ }).click();
  await expect.element(page.getByText(/browse/i).first()).toBeInTheDocument();
  await expect
    .element(page.getByText(/markdown · This site isn't allowed in this thread/))
    .toBeInTheDocument();
  await expect
    .element(page.getByRole("link", { name: "https://img.leak.example/a.png?secret" }))
    .toHaveAttribute("href", "https://img.leak.example/a.png?secret");
  expect(loadsFrom("leak.example")).toEqual([]);
  expect(loadsFrom("google.com")).toEqual([]);

  const allow = (allowlist: ReadonlyArray<string>) => {
    vmState = { ...vmState, allowlist };
    for (const queue of watchers) Queue.offerUnsafe(queue, vmState);
  };
  allow(["img.leak.example"]);
  await vi.waitFor(() =>
    expect(loadsFrom("img.leak.example")).toEqual(
      expect.arrayContaining([
        "video[src] https://img.leak.example/b.mp4",
        "img[src] https://img.leak.example/tool.ico",
      ]),
    ),
  );
  // Asked for, and not there.
  await expect.element(page.getByText("Image unavailable · markdown")).toBeInTheDocument();
  expect(loadsFrom("secret.leak.example")).toEqual([]);
  expect(loadsFrom("google.com")).toEqual([]);
});
