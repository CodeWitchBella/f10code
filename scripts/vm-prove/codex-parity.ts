// oxlint-disable effecttsgo/global-fetch -- the upload is a plain request, as a browser makes it.
/**
 * The part of `vm:prove:codex` for what a Claude thread already has in a VM: T3's tools, the user's
 * MCP servers, attachments, a history that outlives the disk, titles, delegation and the project's
 * own instructions.
 */
import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { VmId } from "@t3tools/contracts/vm";
import { VM_GUEST_HOME, vmMirrorDirectory } from "@t3tools/vm-firecracker/runtime";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  type GuestTerminal,
  type openTerminal,
  randomId,
  type T3Client,
  VM_PROVE_ECHO_TEXT,
} from "../vm-prove.ts";
import { cutRestore, fullDisk } from "./history-restore.ts";
import type { SeenRequest } from "./scripted-openai.ts";

/** Opted into VM threads while the thread already runs. */
export const LATE_SERVER = "vm-prove-late";
export const ECHO_SERVER = "vm-prove-echo";
export const PROJECT_INSTRUCTIONS = "vm-prove: the project's own instructions";

interface Turn {
  readonly requests: ReadonlyArray<SeenRequest>;
  readonly completed: boolean;
  readonly summary: string;
  /** The thread's last one, or empty. */
  readonly error: string;
  readonly reply: string;
  readonly projection: OrchestrationV2ThreadProjection;
}

const BOOT_ID = "/proc/sys/kernel/random/boot_id";
const BOOT = `Run: echo boot=$(cat ${BOOT_ID})`;
const bootOf = (text: string) => /boot=([0-9a-f-]{36})/u.exec(text)?.[1];
/** As a replacement in a string, `$&` is what was replaced: the host's path. */
const FIRST_FILE = "first $& $$.txt";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export const allowInVms = Effect.fnUntraced(function* (
  client: T3Client,
  server: string,
  vmThreads: boolean,
) {
  const { mcpServers } = yield* client["server.getSettings"]({});
  yield* client["server.updateSettings"]({
    patch: { mcpServers: { [server]: { ...mcpServers[server]!, vmThreads } } },
  });
});

const post = async (url: URL, type: string, body: Buffer<ArrayBuffer>) => {
  const response = await fetch(url, { method: "POST", headers: { "content-type": type }, body });
  if (!response.ok) throw new Error(`An upload was refused: ${response.status}`);
};

export const proveParity = Effect.fn("vmProve.codexParity")(function* <
  LaunchError,
  TurnError,
  R,
>(input: {
  readonly client: T3Client;
  readonly check: (probe: string, name: string, ok: boolean, detail: string) => void;
  readonly launch: (
    text: string,
    options: { readonly generateTitle: true },
  ) => Effect.Effect<
    { readonly threadId: ThreadId; readonly projection: OrchestrationV2ThreadProjection },
    LaunchError,
    R
  >;
  readonly turn: (
    threadId: ThreadId,
    text: string,
    attachments?: ReadonlyArray<ChatAttachment>,
  ) => Effect.Effect<Turn, TurnError, R>;
  readonly inGuest: <A, E2, R2>(
    threadId: ThreadId,
    use: (terminal: GuestTerminal) => Effect.Effect<A, E2, R2>,
  ) => Effect.Effect<
    A,
    Effect.Error<ReturnType<typeof openTerminal>> | E2,
    R | Exclude<R2, Scope.Scope>
  >;
  readonly awaitHibernated: (threadId: ThreadId) => Effect.Effect<boolean, TurnError, R>;
  readonly origin: string;
  readonly summary: (projection: OrchestrationV2ThreadProjection) => string;
  readonly seen: ReadonlyArray<SeenRequest>;
  readonly base: string;
  /** Holds everything of the host's: no guest may be told a path in it. */
  readonly temp: string;
  /** In the host's own Codex folder and in the MCP servers' config. */
  readonly canary: string;
}) {
  const { client, check, launch, turn, inGuest, summary, seen } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nonce = yield* randomId;
  const projectionOf = (threadId: ThreadId) =>
    client["orchestration.getThreadProjection"]({ threadId });
  const texts = (projection: OrchestrationV2ThreadProjection) =>
    projection.turnItems.flatMap((item) => (item.type === "assistant_message" ? [item.text] : []));
  const sent = (projection: OrchestrationV2ThreadProjection) =>
    projection.turnItems.flatMap((item) =>
      item.type === "dynamic_tool" ? (sentMessageFromToolItem(item) ?? []) : [],
    );
  const say = (text: string) => `Call: mcp__t3_code__send_to_user {"message":"${text}"}`;
  const delegate = (task: string, isolation: "shared" | "vm") =>
    `Call: mcp__t3_code_direct__delegate_task ${JSON.stringify({ task, isolation, mode: "wait" })}`;
  const childOf = ({ projection }: Pick<Turn, "projection">) =>
    projection.subagents.findLast(({ origin }) => origin === "app_owned")?.childThreadId ?? null;

  yield* Console.log("Launching a Codex thread that uses T3's tools...");
  const { threadId: parent, projection: launched } = yield* launch(say(`${nonce}-parent`), {
    generateTitle: true,
  });
  const first = seen.find(
    ({ prompt = "", keys }) => keys === undefined && prompt.includes(`${nonce}-parent`),
  );
  const { title } = (yield* client["orchestration.subscribeThread"]({ threadId: parent }).pipe(
    Stream.mapEffect(() => projectionOf(parent)),
    Stream.map(({ thread }) => thread),
    Stream.filter((thread) => thread.title.startsWith("scripted")),
    Stream.runHead,
    Effect.timeoutOption("30 seconds"),
    Effect.map(Option.flatten),
    Effect.map(Option.getOrUndefined),
  )) ?? { title: launched.thread.title };
  const written = seen.filter(({ keys = [] }) => keys.length > 0);
  const kept = yield* inGuest(parent, (terminal) =>
    terminal.shell(
      `find ~/.codex -name 'rollout-*' | wc -l; ls -d /tmp/tmp.* 2>/dev/null | wc -l; cat ${BOOT_ID}`,
      "Codex's history",
    ),
  );
  const [rollouts, leftovers, parentBoot] = kept.trim().split("\n");
  check(
    "18 titles",
    "The title and the branch name come from the guest's own Codex, which leaves nothing behind",
    title === "scripted title" &&
      written.some(({ keys }) => keys?.includes("branch")) &&
      written.every(({ login }) => login === "main") &&
      rollouts === "1" &&
      leftovers === "0",
    `title: ${title}; branch: ${launched.thread.branch}; asked for: ${written.map(({ keys, login }) => `${keys?.join("+")} as ${login}`).join(", ")}; threads in the guest's history: ${rollouts}; temporary folders: ${leftovers}`,
  );
  check(
    "21 instructions",
    "Codex reads the project's AGENTS.md, T3's text for VM threads and nothing of the user's own",
    first?.instructions?.includes(PROJECT_INSTRUCTIONS) === true &&
      first.instructions.includes("You work in a VM.") &&
      !first.instructions.includes("link_pull_request") &&
      !first.instructions.includes("orchestrator_capabilities") &&
      !first.instructions.includes(input.canary),
    `the project's: ${first?.instructions?.includes(PROJECT_INSTRUCTIONS)}; for VMs: ${first?.instructions?.includes("You work in a VM.")}; the user's: ${first?.instructions?.includes(input.canary)}`,
  );
  check(
    "14 T3 tools",
    "A tool of T3's acts for the thread that called it",
    sent(launched).includes(`${nonce}-parent`),
    `sent to the user: ${sent(launched).join(" | ")}; ${summary(launched)}`,
  );

  yield* Console.log("Delegating in the same VM...");
  const told = yield* turn(parent, delegate(say(`${nonce}-child`), "shared"));
  const shared = childOf(told);
  const sharedProjection = shared === null ? undefined : yield* projectionOf(shared);
  const both = yield* Effect.forEach(
    shared === null ? [] : [parent, shared],
    (threadId, index) => turn(threadId, say(`${nonce}-both-${index}`)),
    { concurrency: "unbounded" },
  );
  check(
    "14 T3 tools",
    "In a VM that two threads share, each call is the calling thread's",
    sharedProjection !== undefined &&
      sent(sharedProjection).includes(`${nonce}-child`) &&
      !sent(told.projection).includes(`${nonce}-child`) &&
      both.length === 2 &&
      both.every(
        ({ projection }, index) =>
          sent(projection).includes(`${nonce}-both-${index}`) &&
          !sent(projection).includes(`${nonce}-both-${1 - index}`),
      ),
    `the child's: ${sharedProjection === undefined ? "(no child)" : sent(sharedProjection).join(" | ")}; then the parent's and the child's: ${both
      .map(({ projection }) => sent(projection).join(", "))
      .join(" | ")}; ${told.summary}`,
  );
  const sameVm = yield* turn(parent, delegate(BOOT, "shared"));
  const ownVm = yield* turn(parent, delegate(BOOT, "vm"));
  const childBoot = Effect.fnUntraced(function* (delegated: Turn) {
    const child = childOf(delegated);
    return child === null ? undefined : bootOf(texts(yield* projectionOf(child)).join("\n"));
  });
  const sharedBoot = yield* childBoot(sameVm);
  const ownBoot = yield* childBoot(ownVm);
  check(
    "19 delegation",
    "A task runs in the same VM, and one with isolation 'vm' in a VM of its own",
    sameVm.completed &&
      ownVm.completed &&
      sharedBoot === parentBoot &&
      ownBoot !== undefined &&
      ownBoot !== parentBoot,
    `this VM: ${parentBoot}; shared: ${sharedBoot}; own: ${ownBoot}; ${ownVm.summary}`,
  );
  const native = yield* turn(parent, `Spawn: ${BOOT} | tee /tmp/native-subagent`);
  const nativeRan = yield* inGuest(parent, (terminal) =>
    terminal.shell("cat /tmp/native-subagent", "what Codex's own subagent wrote"),
  );
  const natives = native.projection.subagents.filter(({ origin }) => origin === "provider_native");
  check(
    "19 delegation",
    "Codex's own subagent runs in the guest, and shows in the thread",
    native.completed && bootOf(nativeRan) === parentBoot && natives.length === 1,
    `${native.summary}; it wrote: ${nativeRan.trim()}; shown: ${natives.map(({ status, title: name }) => `${name} (${status})`).join(", ") || "none"}`,
  );

  yield* Console.log("Using the user's MCP servers...");
  const echo = (server: string) => `Call: mcp__${server.replaceAll("-", "_")}__echo {}`;
  const echoed = yield* turn(parent, echo(ECHO_SERVER));
  const beforeOptIn = yield* turn(parent, echo(LATE_SERVER));
  yield* allowInVms(client, LATE_SERVER, true);
  const optedIn = yield* turn(parent, echo(LATE_SERVER));
  yield* allowInVms(client, LATE_SERVER, false);
  const optedOut = yield* turn(parent, echo(LATE_SERVER));
  const answered = ({ reply }: Turn) => reply.includes(VM_PROVE_ECHO_TEXT);
  check(
    "15 user MCP",
    "A server opted into VM threads answers from the host, and others are not offered",
    answered(echoed) && !answered(beforeOptIn),
    `opted in: ${echoed.reply.slice(0, 200)}; not opted in: ${beforeOptIn.reply.slice(0, 200)}`,
  );
  check(
    "15 user MCP",
    "Opting in or out reaches a running thread with its next message",
    answered(optedIn) && !answered(optedOut) && optedOut.completed,
    `in: ${optedIn.reply.slice(0, 200)}; out: ${optedOut.reply.slice(0, 200)}`,
  );

  yield* Console.log("Sending attachments...");
  const upload = Effect.fnUntraced(function* (text: string, content: string) {
    return yield* Effect.forEach(
      [
        {
          // Codex splits some lists of images at the comma.
          file: { type: "image" as const, name: "vm-prove, 1.png", mimeType: "image/png" as const },
          data: Buffer.from(PIXEL, "base64"),
        },
        {
          file: { type: "file" as const, name: text, mimeType: "text/plain" },
          data: Buffer.from(content),
        },
      ],
      Effect.fnUntraced(function* ({ file, data }) {
        const sized = { ...file, sizeBytes: data.length };
        const { attachmentId, relativeUrl } = yield* client["attachments.createUploadUrl"](sized);
        yield* Effect.promise(() => post(new URL(relativeUrl, input.origin), file.mimeType, data));
        return { ...sized, id: attachmentId } as ChatAttachment;
      }),
    );
  });
  const guestFolder = `${VM_GUEST_HOME}/.t3/attachments`;
  const from = seen.length;
  const attached = yield* turn(
    parent,
    `Run: cat ${guestFolder}/*/first*.txt`,
    yield* upload(FIRST_FILE, `${nonce}-attached`),
  );
  const sentAttached = seen.slice(from).find(({ images = 0 }) => images > 0);
  check(
    "16 attachments",
    "An image and a file reach the guest, and Codex is told where they are there",
    attached.reply.includes(`${nonce}-attached`) &&
      sentAttached?.prompt?.includes(`${guestFolder}/`) === true &&
      sentAttached.prompt.includes(`/${FIRST_FILE}`) &&
      !sentAttached.prompt.includes(input.temp),
    `${attached.reply.slice(0, 200)}; images: ${sentAttached?.images}; the prompt: ${sentAttached?.prompt?.replaceAll("\n", " ").slice(0, 500)}`,
  );
  const running = yield* Effect.forkChild(turn(parent, "Run: sleep 12"));
  const activeRun = yield* Effect.suspend(() => projectionOf(parent)).pipe(
    Effect.delay("500 millis"),
    Effect.repeat({
      until: ({ runs, turnItems }) =>
        runs.at(-1)?.status === "running" &&
        turnItems.some(
          (item) => item.type === "command_execution" && item.input.includes("sleep 12"),
        ),
    }),
    Effect.timeout("30 seconds"),
  );
  const steerId = yield* randomId;
  yield* client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId: CommandId.make(steerId),
    threadId: parent,
    messageId: MessageId.make(steerId),
    text: `Run: cat ${guestFolder}/*/second.txt`,
    attachments: yield* upload("second.txt", `${nonce}-steered`),
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "steer_active", targetRunId: activeRun.runs.at(-1)!.id },
  });
  const steered = yield* Fiber.join(running);
  check(
    "16 attachments",
    "So does one that steers a running turn",
    steered.reply.includes(`${nonce}-steered`),
    steered.summary,
  );

  const asleep = yield* input.awaitHibernated(parent);
  const awake = yield* turn(parent, echo(ECHO_SERVER));
  const awakeT3 = yield* turn(parent, say(`${nonce}-awake`));
  check(
    "5 hibernation",
    "After MCP calls, a title, tasks and copies of the history, the VM hibernates, and the tools work again after it",
    asleep && answered(awake) && sent(awakeT3.projection).includes(`${nonce}-awake`),
    `hibernated: ${asleep}; then ${awake.reply.slice(0, 200)}; ${awakeT3.summary}`,
  );

  yield* Console.log("Deleting the VM...");
  yield* inGuest(parent, (terminal) =>
    terminal.shell(
      "ln -s /etc/passwd ~/.codex/sessions/link.jsonl; mkfifo ~/.codex/sessions/pipe.jsonl; ln -s / ~/.codex/sessions/2020; echo made",
      "a hostile history",
    ),
  );
  yield* turn(parent, `Run: echo ${nonce}-last`);
  yield* client["threads.deleteVm"]({ threadId: parent });
  const mirror = path.join(vmMirrorDirectory(path, input.base, VmId.make(parent)), "codex");
  const mirrored = yield* fs.readDirectory(mirror, { recursive: true });
  const plain = yield* Effect.forEach(mirrored, (name) =>
    fs.readLink(path.join(mirror, name)).pipe(
      Effect.as(false),
      Effect.orElseSucceed(() => !/(?:link|pipe)\.jsonl/u.test(name)),
    ),
  );
  const resumedFrom = seen.length;
  const resumed = yield* turn(parent, BOOT);
  const newBoot = bootOf(resumed.reply);
  const history = resumed.requests[0]?.history ?? [];
  const childResumed = shared === null ? undefined : yield* turn(shared, BOOT);
  check(
    "17 history",
    "After Delete VM the thread and the one it shares its VM with go on where they were",
    resumed.completed &&
      newBoot !== undefined &&
      newBoot !== parentBoot &&
      history[0]?.includes(`${nonce}-parent`) === true &&
      history.some((prompt) => prompt.includes(`${nonce}-last`)) &&
      childResumed?.completed === true &&
      childResumed.requests[0]?.history?.some((prompt) => prompt.includes(`${nonce}-child`)) ===
        true,
    `boot: ${parentBoot}, then ${newBoot}; prompts the model got: ${history.length}, first ${history[0]}, last ${history.at(-1)}; the child's: ${childResumed?.requests[0]?.history?.join(" | ")}; ${seen.length - resumedFrom} requests`,
  );
  check(
    "17 history",
    "The host's copy takes only plain files, whatever the guest put there",
    mirrored.some((name) => name.includes("rollout-")) && plain.every(Boolean),
    `${mirrored.length} files and folders`,
  );
  yield* client["threads.stopVm"]({ threadId: parent });
  const restarted = yield* turn(parent, BOOT);
  check(
    "17 history",
    "So does one whose VM boots anew from its disk, as after an update of the image",
    restarted.completed &&
      bootOf(restarted.reply) !== newBoot &&
      restarted.requests[0]?.history?.[0]?.includes(`${nonce}-parent`) === true,
    `boot: ${bootOf(restarted.reply)}; prompts the model got: ${restarted.requests[0]?.history?.length}`,
  );
  yield* Console.log("Killing the VM while it gets its history back...");
  let again = restarted;
  const restore = {
    client,
    base: input.base,
    threadId: parent,
    folder: path.join("codex", "sessions"),
    send: Effect.map(turn(parent, `Run: echo ${nonce}-cut`), (sentTurn) => {
      again = sentTurn;
      return {
        status: sentTurn.projection.runs.at(-1)?.status ?? "missing",
        error: sentTurn.error,
      };
    }),
  };
  const cut = yield* cutRestore(restore);
  check(
    "17 history",
    "A VM killed while it gets its history back gets all of it at the next message, and the host's copy stays whole",
    cut.ok &&
      again.requests[0]?.history?.[0]?.includes(`${nonce}-parent`) === true &&
      again.requests[0].history.some((prompt) => prompt.includes(`${nonce}-last`)),
    `${cut.detail}; prompts the model got: ${again.requests[0]?.history?.length}; ${again.summary}`,
  );
  yield* Console.log("Filling the VM's disk...");
  const { healthy, full } = yield* fullDisk({
    ...restore,
    guestFolder: ".codex/sessions",
    shell: (command) =>
      inGuest(parent, (terminal) => terminal.shell(command, "a full disk's history")),
  });
  check(
    "17 history",
    "A VM with a newer history than the host's copy goes on without a restore, also when that wouldn't fit",
    healthy.ok,
    healthy.detail,
  );
  check(
    "17 history",
    "A VM too full for its history says so, opens a terminal, and goes on once there is room",
    full.ok && again.requests[0]?.history?.[0]?.includes(`${nonce}-parent`) === true,
    `${full.detail}; prompts the model got: ${again.requests[0]?.history?.length}`,
  );
});
