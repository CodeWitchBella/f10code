import {
  EnvironmentId,
  GuestShareId,
  MessageId,
  RunId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { GUEST_COMMAND_OUTPUT_ROUTE, GUEST_HISTORY_ROUTE } from "@t3tools/contracts/guestShare";
import { GuestStreamEvent, type GuestShareView } from "@t3tools/contracts/guestStream";
import {
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { RtcGuestShareId } from "@t3tools/contracts/rtc";
import {
  type GuestConnection,
  type GuestLink,
  type GuestRequestInit,
  RtcDialError,
} from "@t3tools/client-runtime/rtc/guest";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";
import type { GuestDialBudget } from "../../guest/guestDialBudget";
import type { GuestAccess } from "../../guest/guestKeyStore";
import { makeGuestLinkSession } from "../../guest/guestSession";
import type { GuestTransport } from "../../guest/guestTransport";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { GuestPage } from "./GuestPage";

const SHARE_ID = RtcGuestShareId.make("q83vEjRWeJASNFZ4kBI0Vg");
const encodeEvent = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)));
const encodeHistoryPage = Schema.encodeSync(
  Schema.fromJsonString(Schema.toCodecJson(OrchestrationV2ThreadHistoryPage)),
);

const fixture = makeThreadProjectionFixture();
const threadId = fixture.thread.id;
const started = DateTime.makeUnsafe("2026-10-23T10:00:00.000Z");
const finished = DateTime.makeUnsafe("2026-10-23T10:00:05.000Z");

const run = (id: string, ordinal: number, status: OrchestrationV2Run["status"]) =>
  ({
    id: RunId.make(id),
    threadId,
    ordinal,
    providerInstanceId: fixture.thread.providerInstanceId,
    modelSelection: fixture.thread.modelSelection,
    providerThreadId: null,
    userMessageId: MessageId.make(`user-${id}`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: started,
    startedAt: started,
    completedAt: status === "running" ? null : finished,
    checkpointId: null,
    contextHandoffId: null,
  }) satisfies OrchestrationV2Run;

const itemBase = (id: string, ordinal: number, runId = "run-1") => ({
  id: TurnItemId.make(id),
  threadId,
  runId: RunId.make(runId),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal,
  status: "completed" as const,
  title: null,
  startedAt: started,
  completedAt: finished,
  updatedAt: finished,
});

const reply = (id: string, ordinal: number, text: string, runId?: string) =>
  ({
    ...itemBase(id, ordinal, runId),
    type: "assistant_message",
    messageId: MessageId.make(id),
    text,
    streaming: false,
  }) satisfies OrchestrationV2TurnItem;

const items: ReadonlyArray<OrchestrationV2TurnItem> = [
  {
    ...itemBase("user", 0),
    type: "user_message",
    createdBy: "user",
    creationSource: "web",
    messageId: MessageId.make("user"),
    inputIntent: "turn_start",
    text: "Run the checks",
    attachments: [],
  },
  // As the owner's stream sends it: the output loads when the row expands.
  {
    ...itemBase("command", 1),
    type: "command_execution",
    input: "vp run check:changed",
    outputOmitted: true,
    exitCode: 0,
  },
  {
    ...itemBase("visual", 2),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    input: null,
    output: { htmlRender: { attachmentId: "thread-a-1", title: "Chart", height: 200 } },
  },
  reply("reply", 3, "All checks pass."),
  // T3 Code sends this itself when a usage limit resets.
  {
    ...itemBase("resume", 4),
    type: "user_message",
    createdBy: "agent",
    creationSource: "server",
    messageId: MessageId.make("resume"),
    inputIntent: "turn_start",
    text: "Continue where you left off.",
    attachments: [],
  },
];

const view: GuestShareView = {
  shareId: GuestShareId.make(SHARE_ID),
  title: "Fix login",
  guestName: "Sam",
  expiresAt: "2026-10-24T10:00:00.000Z",
  messages: [],
  model: { driver: ProviderDriverKind.make("codex"), name: "GPT-5.4", shortName: "5.4" },
};

/** The stream's opening, as the server sends it: the share, then the owner's snapshot. */
const opening = (
  runs: ReadonlyArray<OrchestrationV2Run>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  historyCursor?: string,
): ReadonlyArray<GuestStreamEvent> => [
  { type: "view", view },
  {
    type: "thread",
    item: {
      kind: "snapshot",
      snapshotSequence: 1,
      ...(historyCursor === undefined ? {} : { historyCursor, hasMoreHistory: true }),
      projection: {
        ...fixture,
        runs,
        turnItems,
        visibleTurnItems: turnItems.map((item, position) => ({
          position,
          visibility: "local",
          sourceThreadId: threadId,
          sourceItemId: item.id,
          item,
        })),
      },
    },
  },
];

const finalOutput = JSON.stringify({
  kind: "replace",
  text: "4 files checked\n",
  truncated: false,
  running: false,
});

const sse = (frames: ReadonlyArray<string>) =>
  new Response(
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        for (const data of frames)
          controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
      },
    }),
  );

type Routes = (path: string, init?: GuestRequestInit) => Promise<Response> | Response | undefined;

/** The guest routes of one share; `routes` answers first. */
const guestRoutes =
  (events: ReadonlyArray<GuestStreamEvent>, routes: Routes = () => undefined): Routes =>
  (path, init) => {
    const own = routes(path, init);
    if (own !== undefined) return own;
    if (path.startsWith("/api/guest/session")) {
      return Response.json({ shareId: SHARE_ID, guestName: "Sam", expiresAt: view.expiresAt });
    }
    if (path.startsWith("/api/guest/stream")) return sse(events.map((event) => encodeEvent(event)));
    if (path.startsWith(GUEST_COMMAND_OUTPUT_ROUTE)) return sse([finalOutput]);
    return new Response(null, { status: 204 });
  };

const connectionTo = (routes: Routes): GuestConnection => {
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  return {
    request: async (path, init) => (await routes(path, init)) ?? new Response(null),
    closed,
    close: resolve,
  };
};

const access: GuestAccess = {
  shareId: SHARE_ID,
  environmentId: EnvironmentId.make("6f1d2c3b-4a59-4e8d-9c7b-0a1b2c3d4e5f"),
  pins: {} as GuestAccess["pins"],
  keys: {} as GuestAccess["keys"],
  expiresAt: Number.MAX_SAFE_INTEGER,
};

const unlimited: GuestDialBudget = { nextAt: (now) => now, take: () => () => {}, clear: () => {} };

/** A guest link over a transport the test plays, with this browser's keys for it if it has any. */
function guestLink(options: {
  readonly transport: Partial<GuestTransport>;
  readonly stored?: GuestAccess | null;
}) {
  let kept = options.stored === undefined ? access : options.stored;
  const link = makeGuestLinkSession({
    shareId: SHARE_ID,
    link: { shareId: SHARE_ID } as GuestLink,
    access: kept,
    store: {
      get: async () => kept,
      put: async (next) => {
        kept = next;
      },
      remove: async () => {
        kept = null;
      },
    },
    transport: {
      join: () => Promise.reject(new Error("The page joined without being asked.")),
      connect: () => Promise.reject(new Error("The page dialed without being asked.")),
      ...options.transport,
    },
    budgets: { joins: unlimited, connects: unlimited },
    tabs: { full: async () => false, hold: () => () => {} },
  });
  return { link, kept: () => kept, [Symbol.dispose]: link.dispose };
}

const joinedTo = (routes: Routes) =>
  guestLink({ transport: { connect: async () => connectionTo(routes) } });

/** The guest page's path, which keeps the app's connection runtime off. */
function visitGuestPage(): Disposable {
  const previous = `${window.location.pathname}${window.location.search}`;
  window.history.replaceState(window.history.state, "", "/guest");
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

describe("GuestPage", () => {
  it("shows the shared thread in the real timeline without opening an environment connection", async () => {
    using _page = visitGuestPage();
    using guest = joinedTo(guestRoutes(opening([run("run-1", 1, "completed")], items)));
    using fetch = vi.spyOn(window, "fetch");
    using socket = vi.spyOn(window, "WebSocket");
    const container = document.createElement("div");
    container.style.cssText = "height: 900px; width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(<GuestPage link={guest.link} />, { container });

    await expect.element(screen.getByText("All checks pass.")).toBeVisible();
    // Screen readers name who wrote each message: the owner, the agent, then T3 Code itself.
    await expect.element(screen.getByText("Continue where you left off.")).toBeInTheDocument();
    expect(
      screen
        .getByRole("heading", { level: 3 })
        .elements()
        .map((heading) => heading.textContent),
    ).toEqual(["Owner", "T3 Code", "T3 Code"]);
    // A finished turn folds its work, as it does for the owner; the command is inside.
    await userEvent.click(screen.getByRole("button", { name: /Worked for/ }));
    await expect.element(screen.getByText("vp run check:changed")).toBeVisible();
    // Expanding the command shows its output, read through the guest route.
    await userEvent.click(screen.getByText("vp run check:changed"));
    await expect.element(screen.getByText("4 files checked")).toBeVisible();
    // A visual can't be both isolated and offline here, so its place says who can show it.
    await expect.element(screen.getByText(/^Visual: Chart\./)).toBeInTheDocument();
    expect(screen.container.querySelector("iframe")).toBeNull();
    // Guests cannot act on the thread, so no control offers to.
    expect(screen.container.querySelector('[aria-label="Fork from this response"]')).toBeNull();
    expect(socket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    // The composer names the thread's model, as the owner's does, with nothing to pick.
    await expect.element(screen.getByLabelText("Model: GPT-5.4")).toBeVisible();
  });

  it("sends attached files with the message, as form data", async () => {
    const messages: Array<GuestRequestInit | undefined> = [];
    using guest = joinedTo(
      guestRoutes(opening([run("run-1", 1, "completed")], items), (path, init) => {
        if (path === `/api/guest/messages?share=${SHARE_ID}`) messages.push(init);
        return undefined;
      }),
    );
    await using screen = await render(<GuestPage link={guest.link} />);

    await expect.element(screen.getByLabelText("Attach files")).toBeVisible();
    const notes = new File(["hello"], "notes.txt", { type: "text/plain" });
    await userEvent.upload(screen.getByLabelText("Files to attach"), notes);
    await expect.element(screen.getByText("notes.txt")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]?.method).toBe("POST");
    const form = messages[0]?.body as FormData;
    expect(form.get("shareId")).toBe(SHARE_ID);
    expect(form.get("text")).toBe("");
    expect((form.get("file") as File).name).toBe("notes.txt");
    // Sent files leave the composer.
    await expect.element(screen.getByText("notes.txt")).not.toBeInTheDocument();
  });

  it("keeps the same text retyped while the send is pending", async () => {
    const post = Promise.withResolvers<Response>();
    const sent = vi.fn<() => Promise<Response>>(() => post.promise).mockName("send");
    using guest = joinedTo(
      guestRoutes(opening([run("run-1", 1, "completed")], items), (path) =>
        path === `/api/guest/messages?share=${SHARE_ID}` ? sent() : undefined,
      ),
    );
    await using screen = await render(<GuestPage link={guest.link} />);

    const composer = screen.getByRole("textbox");
    await userEvent.fill(composer, "Same text");
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    await userEvent.clear(composer);
    await userEvent.fill(composer, "Same text");

    await act(() => post.resolve(new Response(null, { status: 204 })));
    await expect.element(composer).toHaveValue("Same text");
  });

  it("loads earlier guest turns past notifications until reaching the earlier user message", async () => {
    const notice: OrchestrationV2TurnItem = {
      ...itemBase("notice-1", 1),
      type: "notification",
      source: { kind: "monitor" },
      outcome: "completed",
      summary: "Checks finished",
    };
    const prompt: OrchestrationV2TurnItem = {
      ...itemBase("prompt-0", 0),
      type: "user_message",
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("prompt-0"),
      inputIntent: "turn_start",
      text: "Original user request",
      attachments: [],
    };
    const row = (item: OrchestrationV2TurnItem) => ({
      position: 0,
      visibility: "local" as const,
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    });
    const cursors: string[] = [];
    using guest = joinedTo(
      guestRoutes(
        opening([run("run-1", 1, "completed")], [reply("tail", 2, "Latest reply")], "cursor-2"),
        (path) => {
          if (!path.startsWith(`${GUEST_HISTORY_ROUTE}?`)) return undefined;
          const cursor = new URL(path, window.location.origin).searchParams.get("cursor")!;
          cursors.push(cursor);
          const historyPage: OrchestrationV2ThreadHistoryPage =
            cursor === "cursor-2"
              ? {
                  snapshotSequence: 1,
                  items: [row(notice)],
                  nextCursor: "cursor-1",
                  hasMoreHistory: true,
                  hasEarlierUserMessage: true,
                }
              : {
                  snapshotSequence: 1,
                  items: [row(prompt)],
                  nextCursor: null,
                  hasMoreHistory: false,
                };
          return new Response(encodeHistoryPage(historyPage));
        },
      ),
    );
    await using screen = await render(<GuestPage link={guest.link} />);
    await expect.element(screen.getByText("Latest reply")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Load earlier turns" }));
    await expect.element(screen.getByText("Original user request")).toBeInTheDocument();
    expect(cursors).toEqual(["cursor-2", "cursor-1"]);
  });

  it("joins only when asked, takes a name, and forgets its keys when the owner ends it", async () => {
    let guestName: string | null = null;
    let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
    const send = (event: GuestStreamEvent) =>
      stream?.enqueue(new TextEncoder().encode(`data: ${encodeEvent(event)}\n\n`));
    const session = () =>
      Response.json({ shareId: SHARE_ID, guestName, expiresAt: view.expiresAt });
    const join = vi.fn<GuestTransport["join"]>(async () => access).mockName("join");
    using guest = guestLink({
      stored: null,
      transport: {
        join,
        connect: async () =>
          connectionTo(
            guestRoutes([], (path, init) => {
              if (path.startsWith("/api/guest/session")) return session();
              if (path.startsWith("/api/guest/redeem")) {
                guestName = JSON.parse(init?.body as string).name;
                return session();
              }
              if (!path.startsWith("/api/guest/stream")) return undefined;
              return new Response(
                new ReadableStream<Uint8Array>({
                  start: (controller) => {
                    stream = controller;
                  },
                }),
              );
            }),
          ),
      },
    });
    await using screen = await render(<GuestPage link={guest.link} />);

    await expect.element(screen.getByRole("heading")).toHaveTextContent("Join a shared thread");
    expect(join).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Join" }));
    await userEvent.fill(screen.getByRole("textbox", { name: "Your name" }), "Sam");
    expect(guest.kept()?.shareId).toBe(SHARE_ID);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(stream).toBeDefined());
    for (const event of opening([run("run-1", 1, "completed")], items)) send(event);
    await expect.element(screen.getByText("All checks pass.")).toBeInTheDocument();

    send({ type: "ended" });
    await expect.element(screen.getByText("This guest link has ended")).toBeVisible();
    expect(guest.kept()).toBeNull();
  });

  it.each([
    {
      name: "says that an unanswered link may be closed, and keeps it",
      stored: null,
      error: new RtcDialError({ reason: "no_answer", stage: "pairing" }),
      says: /the link may be closed or expired/,
    },
    {
      name: "ends for a browser whose access was revoked",
      stored: access,
      error: new RtcDialError({ reason: "refused", refusal: "revoked" }),
      says: "This guest link has ended",
    },
    {
      name: "keeps the keys when the owner's version can't open it",
      stored: access,
      error: new RtcDialError({
        reason: "refused",
        refusal: "orchestration_protocol_incompatible",
        srv: { op: 1, sv: "0.0.1" },
      }),
      says: /Ask the owner to update it/,
    },
  ])("$name", async ({ stored, error, says }) => {
    const fail = () => Promise.reject(error);
    using guest = guestLink({ stored, transport: { join: fail, connect: fail } });
    await using screen = await render(<GuestPage link={guest.link} />);
    if (stored === null) await userEvent.click(screen.getByRole("button", { name: "Join" }));
    await expect.element(screen.getByText(says)).toBeVisible();
    expect(guest.kept()).toEqual(error.refusal === "revoked" ? null : stored);
  });
});
