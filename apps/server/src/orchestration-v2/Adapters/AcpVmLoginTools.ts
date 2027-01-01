/**
 * The tool calls of an agent in a login VM, as its user should see them. It reports T3 Code's work
 * tools as any MCP tool, and what they do happens in the thread's VM. So the call is built anew from
 * its arguments, and no path of the login VM passes, which nobody could open.
 */
import { VM_GUEST_HOME } from "@t3tools/vm-firecracker/runtime";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { VM_COMMANDS_ENDED } from "../../vm/VmBackgroundCommands.ts";
import type { VmLoginRecipe } from "../../vm/VmLoginAgents.ts";

/** The work tools' MCP server, as the agent knows it. */
export const WORK_SERVER = "work";
export const T3_SERVER = "t3-code";
/** Before the name of each server of the user's, so that none can pass as another or as a tool of the agent's. */
export const USER_SERVER = "mcp_";
/** Calls that are remembered, for updates that say only what is new. */
const MAX_CALLS = 1_000;
const TOOL_UPDATES: ReadonlySet<unknown> = new Set([
  "tool_call",
  "tool_call_update",
  "tool_call_content_chunk",
  "terminal_update",
  "terminal_output_chunk",
]);

/** The agent used a tool that should be off in its VM, where the sign-in is. */
export class AcpVmForeignToolError extends Schema.TaggedError<AcpVmForeignToolError>()(
  "AcpVmForeignToolError",
  { title: Schema.String },
) {
  override get message(): string {
    return `The agent used a tool of its own (${this.title}), which it may not do where its sign-in is. T3 Code ended it. If this happens again, sign out of this provider and don't use it until T3 Code or the agent is updated.`;
  }
}

type Fields = Readonly<Record<string, unknown>>;
interface Call {
  readonly server: string;
  readonly tool: string;
  /** Undefined once the call has ended. */
  readonly input: Fields | undefined;
  /** What an update of the call says it is of. */
  readonly of: { readonly sessionId: unknown; readonly toolCallId: unknown };
}

const fieldsOf = (value: unknown): Fields => (Predicate.isObject(value) ? { ...value } : {});
const isOpen = (status: unknown) => status === "pending" || status === "in_progress";
const isEnded = (status: unknown) => status === "completed" || status === "failed";
const callKey = (session: unknown, id: unknown) => JSON.stringify([session, id]);
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** Without what names a path or a terminal of the login VM. */
const textContent = (content: unknown) =>
  Array.isArray(content)
    ? content.filter((block) => Predicate.hasProperty(block, "type") && block.type === "content")
    : undefined;
const answerText = (content: ReadonlyArray<unknown> | undefined) =>
  (content ?? []).map((block) => textOf(fieldsOf(fieldsOf(block).content).text)).join("\n");

/** At the end of the command's own output. */
const EXIT_CODE = new RegExp(`\\(exit code (\\d{1,3})\\)(?:\\s*${VM_COMMANDS_ENDED}[^]*)?$`, "u");

/** What a work tool's call shows beside its id and status. */
const shownWork = (
  tool: string,
  input: Fields,
  folder: string,
  answer: string,
  failed: boolean,
): Fields | undefined => {
  const named = textOf(input.path);
  const path = named.startsWith("/")
    ? named
    : named === "~" || named.startsWith("~/")
      ? VM_GUEST_HOME + named.slice(1)
      : named === "" || named === "."
        ? folder
        : `${folder}/${named}`;
  const at = { locations: [{ path }] };
  const command = (line: string) => {
    const code = EXIT_CODE.exec(answer)?.[1];
    return {
      kind: "execute",
      title: line,
      rawInput: { command: line },
      ...(answer === ""
        ? {}
        : { rawOutput: { stdout: answer, ...(failed ? {} : { exitCode: Number(code ?? 0) }) } }),
    };
  };
  const change = (oldText: string | null, newText: string, patch?: object) => ({
    kind: "edit",
    title: path,
    ...at,
    ...(failed ? {} : { content: [{ type: "diff", path, oldText, newText, ...patch }] }),
  });
  switch (tool) {
    case "shell":
      return command(textOf(input.command));
    case "shell_output":
    case "shell_stop":
      return command(`${tool} ${textOf(input.id)}`);
    case "read":
      return { kind: "read", title: path, ...at, rawInput: { ...input, path } };
    case "write":
      // What a replaced file held isn't known here.
      return change(answer.startsWith("Replaced") ? "" : null, textOf(input.content));
    case "edit":
      return change(textOf(input.oldString), textOf(input.newString), {
        patch: { format: "snippet" },
      });
    case "grep":
    case "glob":
      return {
        kind: "search",
        title: textOf(input.pattern),
        ...at,
        rawInput: { pattern: textOf(input.pattern), path },
      };
    default:
      return undefined;
  }
};

export const makeLoginToolCalls = (
  { toolOf, neverRan }: Pick<VmLoginRecipe, "toolOf" | "neverRan">,
  /** The thread's folder in its VM. */
  folder: string,
) => {
  const calls = new Map<string, Call>();
  /** Calls of tools that the agent may just not have. */
  const unknown = new Map<string, { readonly name: string; readonly started: boolean }>();

  const foreign = (title: string) => new AcpVmForeignToolError({ title: title.slice(0, 200) });

  /** A tool call or an update of one, as in ACP's messages. */
  const shown = Effect.fnUntraced(function* (session: unknown, value: unknown) {
    const { locations: _locations, content: said, ...call } = fieldsOf(value);
    const key = callKey(session, call.toolCallId);
    const known = call.sessionUpdate === "tool_call" ? undefined : calls.get(key);
    // An id says which call this is only until that call ends: an agent may use it again.
    const before = known?.input === undefined ? undefined : known;
    const tool = before ?? toolOf(call);
    if (tool === undefined || textOf(call.toolCallId) === "") {
      return yield* foreign(textOf(call.title) || textOf(call.kind) || "unnamed");
    }
    const { server, tool: name } = tool;
    const input = { ...before?.input, ...fieldsOf(call.rawInput) };
    calls.delete(key);
    const oldest = calls.keys().next().value;
    if (calls.size >= MAX_CALLS && oldest !== undefined) calls.delete(oldest);
    calls.set(key, {
      server,
      tool: name,
      input: isEnded(call.status) ? undefined : input,
      of: { sessionId: session, toolCallId: call.toolCallId },
    });
    const content = textContent(said);
    const plain: Fields = { ...call, ...(content === undefined ? {} : { content }) };
    if (server !== WORK_SERVER) return plain;
    const work = shownWork(name, input, folder, answerText(content), call.status === "failed");
    if (work === undefined) return plain;
    const { rawInput: _rawInput, rawOutput: _rawOutput, ...rest } = plain;
    return { ...rest, ...work };
  });

  /**
   * Whether a call is of a tool that the agent doesn't have, or never got to start: Stop, a lost
   * connection or cut-off arguments can end one before. Only its end says so, so nothing is shown
   * until then. Any other word of it is of a tool that runs.
   */
  const isUnknown = Effect.fnUntraced(function* (key: string, call: Fields) {
    const before = call.sessionUpdate === "tool_call" ? undefined : unknown.get(key);
    const name = before?.name ?? textOf(call.name);
    if (neverRan === undefined || name === "" || (before === undefined && toolOf(call))) {
      return false;
    }
    unknown.delete(key);
    const said = answerText(textContent(call.content));
    const started = before?.started === true || call.status === "in_progress";
    if (isOpen(call.status) && said === "" && unknown.size < MAX_CALLS) {
      unknown.set(key, { name, started });
      return true;
    }
    if (call.status === "failed" && (!started || neverRan(said))) return true;
    return yield* foreign(name);
  });

  /** At the end of a turn: one that started and still hasn't failed is of a tool that runs. */
  const endTurn = Effect.suspend(() => {
    const running = [...unknown.values()].find(({ started }) => started);
    unknown.clear();
    return running === undefined ? Effect.void : foreign(running.name);
  });

  /**
   * The parameters of `session/update`, or undefined for one that is not to be shown. Until a prompt
   * was sent no call is `live`: the agent repeats an old session, which may hold the call that ended
   * the agent before.
   */
  const update = Effect.fnUntraced(function* (params: unknown, live: boolean) {
    if (!Predicate.hasProperty(params, "update")) return params;
    const said = fieldsOf(params.update);
    if (!TOOL_UPDATES.has(said.sessionUpdate)) return params;
    if (!live) return undefined;
    const session = Predicate.hasProperty(params, "sessionId") ? params.sessionId : undefined;
    const key = callKey(session, said.toolCallId);
    const known = calls.get(key);
    if ((said.sessionUpdate === "tool_call" || unknown.has(key)) && (yield* isUnknown(key, said))) {
      return undefined;
    }
    switch (said.sessionUpdate) {
      case "tool_call_update": {
        const namesCall = said.title != null || said.kind != null || said.rawInput != null;
        // Adds to a call that ended, and starts none.
        if (
          known !== undefined &&
          known.input === undefined &&
          !namesCall &&
          !isOpen(said.status)
        ) {
          return undefined;
        }
        return { ...params, update: yield* shown(session, said) };
      }
      case "tool_call":
        return { ...params, update: yield* shown(session, said) };
      case "tool_call_content_chunk":
        if (known === undefined) return yield* foreign("unnamed");
        return textContent([said.content])?.length === 1 ? params : undefined;
      default:
        return yield* foreign("a terminal");
    }
  });

  /** The ends of the calls that still run, for an agent that failed and says no more of them. */
  const failOpen = Effect.suspend(() =>
    Effect.forEach(
      [...calls.values()].filter(({ input }) => input !== undefined),
      ({ of: { sessionId, toolCallId } }) => {
        const said = { sessionUpdate: "tool_call_update", toolCallId, status: "failed" };
        return Effect.map(shown(sessionId, said), (update) => ({ sessionId, update }));
      },
    ),
  );

  /** The parameters of a question to the user, which can be about a tool call. */
  const question = Effect.fnUntraced(function* (params: unknown) {
    if (!Predicate.isObject(params)) return params;
    const session = Predicate.hasProperty(params, "sessionId") ? params.sessionId : undefined;
    if (Predicate.hasProperty(params, "toolCall")) {
      return { ...params, toolCall: yield* shown(session, params.toolCall) };
    }
    if (!Predicate.hasProperty(params, "subject")) return params;
    if (!Predicate.hasProperty(params.subject, "toolCall")) return params;
    return {
      ...params,
      subject: { ...params.subject, toolCall: yield* shown(session, params.subject.toolCall) },
    };
  });

  return { update, question, endTurn, failOpen };
};
