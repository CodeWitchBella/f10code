/**
 * Answers a VM thread's Messages API requests from `recordings.ts`. It keeps no state: the
 * conversation in the request says which turn and step comes next, so it carries on after the
 * server restarts or the VM wakes. The guest wrote the request, so nothing in it is trusted to be
 * well formed, and it decides nothing but which recording plays.
 */
import type { VmProviderReplay } from "@t3tools/vm-firecracker/proxy";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import { RECORDINGS, type Recording, type ReplayStep } from "./recordings.ts";

const Block = Schema.Struct({
  type: Schema.String,
  text: Schema.optional(Schema.String),
  is_error: Schema.optional(Schema.Boolean),
});
const Message = Schema.Struct({
  role: Schema.String,
  content: Schema.Union([Schema.String, Schema.Array(Block)]),
});
const Request = Schema.Struct({
  model: Schema.String,
  stream: Schema.optional(Schema.Boolean),
  thinking: Schema.optional(Schema.Struct({ type: Schema.String })),
  tools: Schema.optional(
    Schema.Array(
      Schema.Struct({ name: Schema.String, input_schema: Schema.optional(Schema.Unknown) }),
    ),
  ),
  messages: Schema.Array(Message),
});
type Request = typeof Request.Type;
const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(Request));

export type ReplyBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
  | { readonly type: "tool_use"; readonly name: string; readonly input: unknown };

export interface Reply {
  readonly delayMs: number;
  readonly pace: Recording["pace"];
  readonly content: ReadonlyArray<ReplyBlock>;
}

/** The CLI's own tool for `--json-schema`; titles and branch names are asked for through it. */
const STRUCTURED_OUTPUT = "StructuredOutput";
const FRAME_DELAY_MS = 250;
const CHUNK_DELAY_MS = 30;
const WORDS_PER_CHUNK = 3;

const blocksOf = (message: typeof Message.Type) =>
  typeof message.content === "string"
    ? [{ type: "text", text: message.content, is_error: undefined }]
    : message.content;

/** What the user typed, as opposed to a tool's result or the CLI's own reminders. */
const isPrompt = (message: typeof Message.Type) =>
  message.role === "user" &&
  blocksOf(message).some(
    ({ type, text }) => type === "text" && !text?.trimStart().startsWith("<system-reminder>"),
  );

const JsonSchema = Schema.Struct({
  type: Schema.optional(Schema.Unknown),
  enum: Schema.optional(Schema.Array(Schema.Unknown)),
  properties: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
const decodeJsonSchema = Schema.decodeUnknownOption(JsonSchema);

/** A value that fits the schemas T3 asks generated text with: flat objects of short strings. */
const fitSchema = (schema: unknown, recording: Recording, name = ""): unknown => {
  const known = Option.getOrUndefined(decodeJsonSchema(schema));
  if (known === undefined) return null;
  if (known.enum !== undefined) return known.enum[0];
  if (known.properties !== undefined) {
    return Object.fromEntries(
      Object.entries(known.properties).map(([key, value]) => [
        key,
        fitSchema(value, recording, key),
      ]),
    );
  }
  switch ([known.type].flat()[0]) {
    case "array":
      return [];
    case "boolean":
      return false;
    case "integer":
    case "number":
      return 0;
    case "string":
      return name === "branch" ? `replay-${recording.id}` : `Replay: ${recording.name}`;
    default:
      return null;
  }
};

const fillTurn = (value: unknown, turn: number): unknown => {
  if (typeof value === "string") return value.replaceAll("<turn>", String(turn));
  if (Array.isArray(value)) return value.map((entry) => fillTurn(entry, turn));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, fillTurn(entry, turn)]),
  );
};

const stepBlocks = (step: ReplayStep, turn: number, thinks: boolean): ReadonlyArray<ReplyBlock> => [
  ...(step.thinking !== undefined && thinks
    ? [{ type: "thinking" as const, thinking: step.thinking }]
    : []),
  ...(step.text !== undefined ? [{ type: "text" as const, text: step.text }] : []),
  ...(step.tools ?? []).map(({ name, input }) => ({
    type: "tool_use" as const,
    name,
    input: fillTurn(input, turn),
  })),
];

/** The recording's next reply for this conversation. */
export function nextReply(request: Request): Reply {
  const recording = RECORDINGS.find(({ id }) => id === request.model) ?? RECORDINGS[0];
  const reply = (content: ReadonlyArray<ReplyBlock>, delayMs = FRAME_DELAY_MS): Reply => ({
    delayMs,
    pace: recording.pace,
    content,
  });
  const structured = request.tools?.find(({ name }) => name === STRUCTURED_OUTPUT);
  if (structured !== undefined) {
    return reply([
      {
        type: "tool_use",
        name: STRUCTURED_OUTPUT,
        input: fitSchema(structured.input_schema, recording),
      },
    ]);
  }
  const { messages } = request;
  const prompt = messages.findLastIndex(isPrompt);
  // A stopped turn can leave no assistant message, so prompts are not turns; replies without a
  // tool call are.
  const callsTool = (message: typeof Message.Type) =>
    blocksOf(message).some(({ type }) => type === "tool_use");
  const assistant = messages.flatMap((message, index) =>
    message.role === "assistant" ? [{ index, callsTool: callsTool(message) }] : [],
  );
  const turn = assistant.filter((entry) => entry.index < prompt && !entry.callsTool).length;
  const step = assistant.filter((entry) => entry.index > prompt && entry.callsTool).length;
  // A recording holds only the path where the user agrees, so a refused or failed call ends it.
  const last = messages.at(-1);
  if (
    step > 0 &&
    last !== undefined &&
    blocksOf(last).some(({ type, is_error }) => type === "tool_result" && is_error === true)
  ) {
    return reply([{ type: "text", text: "That step did not run, so the replay ends here." }]);
  }
  const steps = recording.turns[turn % recording.turns.length] ?? [];
  const current = steps[step];
  if (current === undefined) return reply([{ type: "text", text: "The replay has ended." }]);
  const thinks = request.thinking !== undefined && request.thinking.type !== "disabled";
  return reply(stepBlocks(current, turn + 1, thinks), current.delayMs);
}

type SentBlock =
  | Exclude<ReplyBlock, { readonly type: "tool_use" }>
  | (Extract<ReplyBlock, { readonly type: "tool_use" }> & { readonly id: string });

// Replies are built here from the recordings, so they always encode.
const encode = (value: unknown) => JSON.stringify(value);

type ReplayRequest = Parameters<VmProviderReplay>[0];

const play = Effect.fn("VmReplay.play")(function* (
  uuid: Effect.Effect<string>,
  { path, body, response }: ReplayRequest,
) {
  const json = (status: number, text: string) =>
    Effect.sync(() => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(text);
    });
  if (path === "/v1/messages/count_tokens") return yield* json(200, '{"input_tokens":10}');
  const decoded = decodeRequest(body.toString("utf8"));
  if (Option.isNone(decoded)) {
    return yield* json(
      400,
      encode({
        type: "error",
        error: { type: "invalid_request_error", message: "The replay cannot read this." },
      }),
    );
  }
  const request = decoded.value;
  const { content, delayMs, pace } = nextReply(request);
  const withIds: Array<SentBlock> = [];
  for (const block of content) {
    withIds.push(
      block.type === "tool_use"
        ? { ...block, id: `toolu_replay_${(yield* uuid).replaceAll("-", "")}` }
        : block,
    );
  }
  const stopReason = content.some(({ type }) => type === "tool_use") ? "tool_use" : "end_turn";
  const message = {
    id: `msg_replay_${(yield* uuid).replaceAll("-", "")}`,
    type: "message",
    role: "assistant",
    model: request.model,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  };
  yield* Effect.sleep(pace === "instant" ? 0 : delayMs);
  if (request.stream !== true) {
    const signed = withIds.map((block) =>
      block.type === "thinking" ? { ...block, signature: "replay" } : block,
    );
    return yield* json(200, encode({ ...message, content: signed, stop_reason: stopReason }));
  }
  const send = (type: string, data: Readonly<Record<string, unknown>>) =>
    Effect.sync(() => {
      response.write(`event: ${type}\ndata: ${encode({ type, ...data })}\n\n`);
    });
  const sendText = Effect.fnUntraced(function* (
    index: number,
    text: string,
    delta: (text: string) => Readonly<Record<string, unknown>>,
  ) {
    const words = text.split(/(?<=\s)(?=\S)/u);
    const size = pace === "instant" ? Math.max(words.length, 1) : WORDS_PER_CHUNK;
    for (let from = 0; from < words.length; from += size) {
      yield* send("content_block_delta", {
        index,
        delta: delta(words.slice(from, from + size).join("")),
      });
      if (pace !== "instant") yield* Effect.sleep(CHUNK_DELAY_MS);
    }
  });
  response.writeHead(200, { "content-type": "text/event-stream" });
  yield* send("message_start", { message: { ...message, content: [], stop_reason: null } });
  for (const [index, block] of withIds.entries()) {
    if (block.type === "text") {
      yield* send("content_block_start", { index, content_block: { type: "text", text: "" } });
      yield* sendText(index, block.text, (text) => ({ type: "text_delta", text }));
    } else if (block.type === "thinking") {
      yield* send("content_block_start", {
        index,
        content_block: { type: "thinking", thinking: "", signature: "" },
      });
      yield* sendText(index, block.thinking, (thinking) => ({ type: "thinking_delta", thinking }));
      yield* send("content_block_delta", {
        index,
        delta: { type: "signature_delta", signature: "replay" },
      });
    } else {
      const { id, name } = block;
      yield* send("content_block_start", {
        index,
        content_block: { type: "tool_use", id, name, input: {} },
      });
      yield* send("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: encode(block.input) },
      });
    }
    yield* send("content_block_stop", { index });
  }
  yield* send("message_delta", {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  yield* send("message_stop", {});
  yield* Effect.sync(() => response.end());
});

/** Stops playing when the guest hangs up, as its CLI does when the user stops the turn. */
export const makeAnswer = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const answer: VmProviderReplay = (input) =>
    play(Effect.orDie(random.uuidV4()), input).pipe(
      Effect.raceFirst(
        Effect.callback<void>((resume) => {
          const closed = () => resume(Effect.void);
          input.response.once("close", closed);
          return Effect.sync(() => input.response.off("close", closed));
        }),
      ),
    );
  return answer;
});
