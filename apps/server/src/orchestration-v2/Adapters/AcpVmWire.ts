/**
 * What passes between upstream's ACP client and an agent in a guest. The client is made for an agent
 * on the host: it sends host paths, T3's MCP token and the user's commands, and serves files and
 * terminals. So each message is rebuilt here from what may pass, whichever part of the client made
 * it. The agent and all it sends are hostile input.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  codexVmOrchestrationSections,
  t3AcpInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import { withGuestPaths } from "../../vm/VmAttachments.ts";
import type { VmLoginRecipe } from "../../vm/VmLoginAgents.ts";
import {
  type AcpVmForeignToolError,
  type makeLoginToolCalls,
  WORK_SERVER,
} from "./AcpVmLoginTools.ts";
import { pickKeys } from "./CodexVmConfig.ts";

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const REFUSED = -32000;
const INTERNAL_ERROR = -32603;
/** Text is JSON on one line, without its end. */
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

/**
 * What an agent is asked or told, and the parameters it gets. What is left out acts on a login
 * (`auth/*`, `authenticate`, `logout`, `providers/*`), is T3's MCP server over the host's connection
 * (`mcp/*`), or is an extension.
 */
const TO_GUEST: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    initialize: [],
    "session/new": [],
    "session/load": ["sessionId"],
    // In ACP v2 a load is a resume from the start.
    "session/resume": ["sessionId", "replayFrom"],
    "session/fork": ["sessionId"],
    "session/prompt": ["sessionId"],
    "session/cancel": ["sessionId"],
    "session/close": ["sessionId"],
    "session/delete": ["sessionId"],
    "session/set_mode": ["sessionId", "modeId"],
    "session/set_model": ["sessionId", "modelId"],
    "session/set_config_option": ["sessionId", "configId", "type", "value"],
  }).map(([method, params]) => [method, new Set(params)]),
);
/** Requests that start work: the VM stays awake after the answer, until the session's `sleep`. */
const HOLDS_VM: ReadonlySet<string> = new Set([
  "initialize",
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
  "session/prompt",
]);
const OPENS_SESSION: ReadonlySet<string> = new Set([
  "session/new",
  "session/load",
  "session/resume",
  "session/fork",
]);
const SIGNS_IN: ReadonlySet<string> = new Set(["authenticate", "auth/login"]);

/**
 * What an agent may ask of the host: the user's answer. Files and terminals are its guest's, which
 * it has itself, and MCP servers it reaches through the VM's proxy.
 */
const ASKS_USER: ReadonlySet<string> = new Set([
  "session/request_permission",
  "elicitation/create",
]);
/** Questions that may wait for the user at once. Each one is stored and shown. */
const MAX_OPEN_QUESTIONS = 64;

/** Updates that become the provider instance's, which every client gets for all of its threads. */
const SHARED_UPDATES: ReadonlySet<unknown> = new Set([
  "available_commands_update",
  "config_option_update",
]);
const SETS_UP: ReadonlySet<string> = new Set([
  ...OPENS_SESSION,
  "session/set_mode",
  "session/set_model",
  "session/set_config_option",
]);
const MAX_SHARED_CHARS = 1024 * 1024;
const FREE_SHARED_UPDATES = 50;

export interface GuestMcpServer {
  readonly name: string;
  readonly url: string;
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
}

interface AcpVmWireOptions {
  readonly threadId: ThreadId;
  /** Part of the ids of each session that this agent opens as a new one. No other agent has it. */
  readonly run: string;
  /** For an agent in a login VM, which works in the thread's VM through T3 Code's tools. */
  readonly login?: {
    readonly calls: ReturnType<typeof makeLoginToolCalls>;
    /** Ends what the tools still run, as nothing waits for it any more. */
    readonly stopCalls: Effect.Effect<void>;
    /** What the project tells agents, from its files in the thread's VM. */
    readonly projectInstructions: Effect.Effect<string>;
    /** What happened since its last turn, for it to read after the user's message. */
    readonly news: Effect.Effect<string | undefined>;
    /** The agent answered all its prompts, without an error. */
    readonly answered: (how: { readonly cancelled: boolean }) => Effect.Effect<void>;
    readonly commands: VmLoginRecipe["commands"];
    readonly defaultMode: VmLoginRecipe["defaultMode"];
    readonly explain: VmLoginRecipe["explain"];
    readonly notice: VmLoginRecipe["notice"];
    /** Before the client learns that a prompt was answered. */
    readonly afterPrompt: Effect.Effect<void>;
  };
  /** Whether a thread's sessions are in the guest too, so that the agent can fork one. */
  readonly sharesGuest: (threadId: string) => Effect.Effect<boolean>;
  /** The thread's folder in the guest. */
  readonly cwd: string;
  /** Copies in the guest, by the host path that the client names. */
  readonly files: ReadonlyMap<string, string>;
  /** T3's server and the ones the user lets this thread use, as the guest reaches them. */
  readonly mcpServers: Effect.Effect<ReadonlyArray<GuestMcpServer>>;
}

/** What becomes of a message: some go on, some are answered here, and some do neither. */
interface Passed {
  /** One message on each line. */
  readonly on?: string;
  readonly back?: string;
}
const NOTHING: Passed = {};

const message = (fields: object) => encode({ jsonrpc: "2.0", ...fields });
const refusal = (id: unknown, code: number, text: string) =>
  message({ id, error: { code, message: text } });

const PROMPT_OPEN = "<t3_code_instructions>\n";
const PROMPT_CLOSE = "\n</t3_code_instructions>\n\n<user_request>\n";
const RUNTIME_OPEN = "<runtime_info>";

const workToolsInstructions = (folder: string) => `## The project

The project is in \`${folder}\` on another machine than you are. Only the tools of the MCP server \`${WORK_SERVER}\` reach it: they run commands there, and read, search and change its files. Paths in this conversation are paths on that machine. Where you run, that folder is empty and has no Git repository, which says nothing about the project: look with these tools.`;

/** Upstream's instructions name tools and a terminal fallback that only the host has. */
const guestInstructions = (
  text: string,
  hasTools: boolean,
  atLogin: string | undefined,
  folder: string,
) => {
  if (text.startsWith(RUNTIME_OPEN)) {
    return text.replace(`\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`, "");
  }
  const end = text.startsWith(PROMPT_OPEN) ? text.indexOf(PROMPT_CLOSE) : -1;
  if (end === -1) return text;
  const modeOnly = (interactionMode: "default" | "plan") =>
    t3AcpInstructions({
      interactionMode,
      hasT3Mcp: false,
      hasDeviceTools: false,
      hasBrowserTools: false,
    });
  const plan = modeOnly("plan");
  const mode = text.startsWith(PROMPT_OPEN + plan) ? plan : modeOnly("default");
  const sections = [
    ...(atLogin === undefined ? [] : [workToolsInstructions(folder)]),
    ...(hasTools ? codexVmOrchestrationSections(false) : []),
    ...(atLogin ? [atLogin] : []),
  ];
  return PROMPT_OPEN + [mode, ...sections].join("\n\n") + text.slice(end);
};

const opensWithInstructions = (block: unknown) =>
  Predicate.hasProperty(block, "text") && String(block.text).startsWith(PROMPT_OPEN);

/** The agent's command that a prompt is, if it is one. */
const typedCommand = (params: unknown) =>
  Predicate.hasProperty(params, "prompt") && Array.isArray(params.prompt)
    ? params.prompt
        .map((block) =>
          Predicate.hasProperty(block, "text")
            ? /^\s*\/([^\s/]+)(?:\s|$)/u.exec(String(block.text))?.[1]
            : undefined,
        )
        .find((name) => name !== undefined)
    : undefined;

/** A client's capabilities, without what would have the agent work through the host. */
const guestCapabilities = (capabilities: unknown) => ({
  ...(Predicate.isObject(capabilities)
    ? pickKeys(capabilities, new Set(["session", "plan"]))
    : undefined),
  // A URL would be the host's to open.
  elicitation: { form: {} },
});

/** Undefined for a block that a guest can't take. */
const guestBlock = (
  block: unknown,
  files: ReadonlyMap<string, string>,
  hasTools: boolean,
  /** What the project tells an agent in a login VM. */
  atLogin: string | undefined,
  folder: string,
) => {
  if (!Predicate.hasProperty(block, "type")) return undefined;
  if (block.type === "text" && Predicate.hasProperty(block, "text")) {
    const text = guestInstructions(String(block.text), hasTools, atLogin, folder);
    return { type: "text", text: withGuestPaths(text, files) };
  }
  return block.type === "image" || block.type === "audio"
    ? pickKeys(block, new Set(["type", "data", "mimeType"]))
    : undefined;
};

/** ACP v1 and v2 say it in different places. */
const takesHttpMcp = (initialized: unknown) => {
  const at = (value: unknown, ...keys: ReadonlyArray<string>) =>
    keys.reduce<unknown>(
      (inner, key) => (Predicate.hasProperty(inner, key) ? inner[key] : undefined),
      value,
    );
  return (
    at(initialized, "agentCapabilities", "mcpCapabilities", "http") === true ||
    at(initialized, "capabilities", "session", "mcp", "http") != null
  );
};

const isId = (id: unknown): id is string | number =>
  Number.isFinite(id) || (typeof id === "string" && id !== "" && id.length <= 256);

/** Without what only Effect's own client may say in an error. */
const agentError = (error: unknown, explain?: VmLoginRecipe["explain"]) => {
  const { code, message: text, data } = Predicate.isObject(error) ? { ...error } : {};
  const said = typeof text === "string" ? text : "The agent failed without saying why.";
  const known = Predicate.isObject(data) ? { ...data } : {};
  return {
    code: Number.isSafeInteger(code) ? code : INTERNAL_ERROR,
    message: explain?.({ code, message: said, data: known }) ?? said,
    ...(data === undefined ? {} : { data }),
  };
};

/** What an opened session says of its mode, in both places that ACP has for it. */
const inMode = (opened: object, mode: string) => ({
  ...opened,
  ...("modes" in opened && Predicate.isObject(opened.modes)
    ? { modes: { ...opened.modes, currentModeId: mode } }
    : {}),
  ...("configOptions" in opened && Array.isArray(opened.configOptions)
    ? {
        configOptions: opened.configOptions.map((option) =>
          Predicate.hasProperty(option, "category") && option.category === "mode"
            ? { ...option, currentValue: mode }
            : option,
        ),
      }
    : {}),
});

const ownerOf = (threadId: string) => `${encodeURIComponent(threadId)}/`;

type Ids = readonly [value: unknown, ...keys: ReadonlyArray<string>];

/** The parts of a session's id on the host. */
const HOST_SESSION = /^([^/]+)\/([^/]+)\/(.+)$/su;

/**
 * Upstream makes the ids of its records from the agent's for sessions and tool calls, and takes
 * them for unique in a provider instance. Agents in two guests can both count from one, and so can
 * the one that a thread gets after Delete VM. So on the host each such id is behind its thread's id
 * and the run of the agent that opened its session.
 */
const makeHostIds = (threadId: ThreadId, ownRun: string) => {
  const own = ownerOf(threadId);
  /** By the agent's own id of each session that was opened here. */
  const runs = new Map<string, string>();
  /** Of the session that was opened last, for the ones the agent opens itself. */
  let latest = ownRun;
  const runOf = (session: unknown) =>
    (typeof session === "string" ? runs.get(session) : undefined) ?? latest;
  const put = (id: unknown, run: string) =>
    typeof id === "string" && id !== "" ? `${own}${run}/${id}` : undefined;
  const behind = (value: unknown, keys: ReadonlyArray<string>, runFor: (id: unknown) => string) =>
    Predicate.isObject(value)
      ? {
          ...value,
          ...Object.fromEntries(
            Object.entries(value)
              .filter(([key, id]) => keys.includes(key) && id !== null)
              // Without one, upstream refuses the message.
              .map(([key, id]) => [key, put(id, runFor(id))]),
          ),
        }
      : value;
  const sessions = (...[value, ...keys]: Ids) => behind(value, keys, runOf);
  /** `keys` of `value`, each with the ids in it. */
  const inside = (value: unknown, keys: Readonly<Record<string, (inner: unknown) => unknown>>) =>
    Predicate.isObject(value)
      ? {
          ...value,
          ...Object.fromEntries(
            Object.entries(value)
              .filter(([key]) => Object.hasOwn(keys, key))
              .map(([key, inner]) => [key, keys[key]!(inner)]),
          ),
        }
      : value;
  const devinAgent = (value: unknown) => sessions(value, "agentId");
  /** Devin names its subagents' sessions only here. */
  const meta = (value: unknown) =>
    inside(value, {
      "cognition.ai/subagent_started": devinAgent,
      "cognition.ai/subagent_completed": devinAgent,
      "cognition.ai/subagent_context": (context) =>
        Predicate.hasProperty(context, "parentAgentId") && context.parentAgentId === "root"
          ? context
          : sessions(context, "parentAgentId"),
    });
  /** For what a session names that isn't a session. */
  const within = (params: unknown) => {
    const run = runOf(Predicate.hasProperty(params, "sessionId") ? params.sessionId : undefined);
    return (...[value, ...keys]: Ids) => behind(value, keys, () => run);
  };
  return {
    /** Before the agent opens a session: a new one, or `id` again. */
    opening: (id: unknown) => {
      const [, , run, session] = (typeof id === "string" && HOST_SESSION.exec(id)) || [];
      latest = run ?? ownRun;
      if (run !== undefined && session !== undefined) runs.set(session, run);
    },
    opened: (result: unknown) => {
      if (Predicate.hasProperty(result, "sessionId") && typeof result.sessionId === "string") {
        runs.set(result.sessionId, latest);
      }
      return sessions(result, "sessionId");
    },
    update: (params: unknown) => {
      const ofSession = within(params);
      return inside(sessions(params, "sessionId"), {
        update: (value) =>
          inside(
            ofSession(
              sessions(value, "sessionId", "senderSessionId", "recipientSessionId"),
              "toolCallId",
              // The id of the subagent that it starts, which can be that of its tool call.
              ...(Predicate.hasProperty(value, "sessionUpdate") &&
              value.sessionUpdate === "session_message"
                ? ["messageId"]
                : []),
            ),
            { _meta: meta },
          ),
      });
    },
    question: (params: unknown) => {
      const ofSession = within(params);
      const tool = (value: unknown) => ofSession(value, "toolCallId");
      return inside(tool(sessions(params, "sessionId")), {
        toolCall: tool,
        subject: (subject) => inside(tool(subject), { toolCall: tool }),
      });
    },
  };
};

const protocolError = (description: string) =>
  PlatformError.systemError({
    _tag: "InvalidData",
    module: "AcpVmWire",
    method: "message",
    description,
  });

const serverNames = (servers: ReadonlyArray<GuestMcpServer>) =>
  servers
    .map(({ name }) => name)
    .toSorted()
    .join();

export const makeAcpVmWire = (options: AcpVmWireOptions) => {
  const hostIds = makeHostIds(options.threadId, options.run);
  /** The client's requests that the agent hasn't answered. */
  const asked = new Map<string, string>();
  const stopCalls = options.login?.stopCalls ?? Effect.void;
  const calls = options.login?.calls;
  /** The agent's requests that the user hasn't answered. */
  const questions = new Set<string>();
  /** Opened sessions that the client hears of once their mode is set, by the request that sets it. */
  const settingMode = new Map<string, { readonly done: string; readonly failed: string }>();
  let takesHttp = false;
  let prompted = false;
  /** The agent's own id of the session that was asked for last, if it isn't a new one. */
  let opening: string | undefined;
  /** The servers its session was opened with. */
  let loaded: string | undefined;
  let sharedUpdates = 0;
  let dropped = 0;

  /** A fork's source can be another thread's, whose sessions the agent has only in the same guest. */
  const guestSession = Effect.fnUntraced(function* (method: string, id: unknown) {
    const [, owner, , session] = (typeof id === "string" && HOST_SESSION.exec(id)) || [];
    if (owner === undefined) return undefined;
    if (owner === encodeURIComponent(options.threadId)) return session;
    return method === "session/fork" && (yield* options.sharesGuest(decodeURIComponent(owner)))
      ? session
      : undefined;
  });

  const guestParams = Effect.fnUntraced(function* (method: string, params: object) {
    const allowed = TO_GUEST.get(method) ?? new Set();
    const picked = pickKeys(params, allowed);
    if (allowed.has("sessionId")) {
      const sessionId = yield* guestSession(method, picked.sessionId);
      if (sessionId === undefined) return undefined;
      picked.sessionId = sessionId;
    }
    if (method === "initialize") {
      const { clientCapabilities, capabilities } = params as Record<string, unknown>;
      return {
        ...pickKeys(params, new Set(["protocolVersion", "info", "clientInfo"])),
        capabilities: guestCapabilities(capabilities),
        clientCapabilities: {
          ...guestCapabilities(clientCapabilities),
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
      };
    }
    if (OPENS_SESSION.has(method)) {
      const { sessionId } = params as Record<string, unknown>;
      opening =
        method === "session/load" || method === "session/resume"
          ? String(picked.sessionId)
          : undefined;
      hostIds.opening(method === "session/fork" ? undefined : sessionId);
      const servers = takesHttp ? yield* options.mcpServers : [];
      loaded = serverNames(servers);
      return {
        ...picked,
        cwd: options.cwd,
        mcpServers: servers.map((server) => ({ type: "http", headers: [], ...server })),
      };
    }
    if (method === "session/prompt") {
      const { prompt } = params as Record<string, unknown>;
      const blocks = Array.isArray(prompt) ? prompt : [];
      const hasTools = takesHttp && (yield* options.mcpServers).length > 0;
      const project =
        options.login !== undefined && blocks.some(opensWithInstructions)
          ? yield* options.login.projectInstructions
          : options.login && "";
      const kept = blocks.flatMap(
        (block) => guestBlock(block, options.files, hasTools, project, options.cwd) ?? [],
      );
      if (kept.length !== blocks.length) return undefined;
      // A command takes all that follows it for its own.
      const news =
        typedCommand(params) === undefined
          ? yield* options.login?.news ?? Effect.undefined
          : undefined;
      return {
        ...picked,
        prompt:
          news === undefined
            ? kept
            : [...kept, { type: "text", text: `\n\n(From T3 Code, not the user) ${news}` }],
      };
    }
    return picked;
  });

  return {
    hasOtherServers: Effect.suspend(() =>
      takesHttp && loaded !== undefined
        ? Effect.map(options.mcpServers, (servers) => serverNames(servers) !== loaded)
        : Effect.succeed(false),
    ),

    /** From the client. `holds` starts work that the VM stays awake for. */
    toGuest: Effect.fnUntraced(function* (text: string) {
      const sent = Option.getOrUndefined(decode(text));
      if (!Predicate.isObject(sent)) return { ...NOTHING, holds: false };
      const { id, method, params, result, error } = sent as Record<string, unknown>;
      if (typeof method !== "string") {
        // An answer to a question. Whatever else an error holds is about the host.
        if (!questions.delete(String(id))) return { ...NOTHING, holds: false };
        const answer = Predicate.hasProperty(error, "code")
          ? { error: { code: error.code, message: "T3 Code could not answer this." } }
          : { result };
        return { on: message({ id, ...answer }), holds: false };
      }
      const command = method === "session/prompt" ? typedCommand(params) : undefined;
      if (command !== undefined && options.login?.commands?.has(command) === false) {
        const why = `The command /${command} can't be used here, because it would go on after its turn has ended. To send it as text, write something before it.`;
        return { back: refusal(id, INVALID_PARAMS, why), holds: false };
      }
      const allowed = TO_GUEST.has(method)
        ? yield* guestParams(method, Predicate.isObject(params) ? params : {})
        : undefined;
      if (allowed === undefined) {
        yield* Effect.logWarning("An agent in a VM was not sent a message it may not get", {
          method,
        });
        const back = SIGNS_IN.has(method)
          ? refusal(id, REFUSED, "This agent needs a sign-in, which T3 Code can't do in a VM yet.")
          : refusal(id, METHOD_NOT_FOUND, `Not available in a VM: ${method}`);
        return { ...(id === undefined ? NOTHING : { back }), holds: false };
      }
      if (id !== undefined) asked.set(String(id), method);
      if (method === "session/prompt") prompted = true;
      if (method === "session/cancel") yield* stopCalls;
      return {
        on: message({ ...(id === undefined ? {} : { id }), method, params: allowed }),
        holds: HOLDS_VM.has(method),
      };
    }),

    /** From the agent. Fails on what no agent sends. */
    toHost: Effect.fnUntraced(function* (
      text: string,
    ): Effect.fn.Return<Passed, PlatformError.PlatformError | AcpVmForeignToolError> {
      if (text.trim() === "") return NOTHING;
      const said = Option.getOrUndefined(decode(text));
      if (!Predicate.isObject(said) || Array.isArray(said)) {
        return yield* protocolError(
          `The agent in this VM sent something that is not ACP: ${text.slice(0, 200)}`,
        );
      }
      const { id, method, params, result, error } = said as Record<string, unknown>;
      if (id !== undefined && id !== null && !isId(id)) {
        return yield* protocolError("The agent in this VM sent a message with an invalid id.");
      }
      if (typeof method !== "string") {
        const modeSet = settingMode.get(String(id));
        if (modeSet !== undefined) {
          settingMode.delete(String(id));
          return { on: error == null ? modeSet.done : modeSet.failed };
        }
        const request = asked.get(String(id));
        if (request === undefined) return NOTHING;
        asked.delete(String(id));
        const closed: Array<string> = [];
        // A message that steers a turn is a prompt beside the first.
        if (request === "session/prompt" && ![...asked.values()].includes(request)) {
          yield* stopCalls;
          yield* calls?.endTurn ?? Effect.void;
          if (error != null && calls !== undefined) {
            for (const call of yield* calls.failOpen) {
              closed.push(message({ method: "session/update", params: hostIds.update(call) }));
            }
          }
          if (error == null) {
            const cancelled =
              Predicate.hasProperty(result, "stopReason") && result.stopReason === "cancelled";
            yield* options.login?.answered({ cancelled }) ?? Effect.void;
          }
          yield* options.login?.afterPrompt ?? Effect.void;
        }
        if (SETS_UP.has(request) && text.length > MAX_SHARED_CHARS) {
          return yield* protocolError("The agent in this VM sent a list that is too long.");
        }
        if (request === "initialize") takesHttp = takesHttpMcp(result);
        if (error != null) {
          const failed = message({ id, error: agentError(error, options.login?.explain) });
          return { on: [...closed, failed].join("\n") };
        }
        if (!OPENS_SESSION.has(request)) return { on: message({ id, result }) };
        const answer = (opened: unknown) => message({ id, result: hostIds.opened(opened) });
        const mode = options.login?.defaultMode;
        if (
          mode !== undefined &&
          opening !== undefined &&
          Predicate.hasProperty(result, "modes") &&
          Predicate.hasProperty(result.modes, "currentModeId") &&
          result.modes.currentModeId !== mode
        ) {
          // The client only knows which mode to go back to in the process that it left it in, and
          // sets the thread's own after this.
          const setMode = `t3-mode-${String(id)}`;
          settingMode.set(setMode, {
            done: answer(inMode(result, mode)),
            failed: answer(result),
          });
          const params = { sessionId: opening, modeId: mode };
          return { back: message({ id: setMode, method: "session/set_mode", params }) };
        }
        return { on: answer(result) };
      }
      if (id !== undefined && id !== null) {
        const key = String(id);
        const refuse = (code: number, why: string) => ({ back: refusal(id, code, why) });
        if (!ASKS_USER.has(method)) {
          return refuse(METHOD_NOT_FOUND, "T3 Code doesn't offer this. Do it in this VM.");
        }
        if (
          method === "elicitation/create" &&
          !(Predicate.hasProperty(params, "mode") && params.mode === "form")
        ) {
          return refuse(INVALID_PARAMS, "T3 Code shows only forms.");
        }
        if (questions.has(key) || questions.size >= MAX_OPEN_QUESTIONS) {
          return refuse(REFUSED, "Too many questions are waiting for an answer.");
        }
        const shown = calls === undefined ? params : yield* calls.question(params);
        questions.add(key);
        return { on: message({ id, method, params: hostIds.question(shown) }) };
      }
      if (method !== "session/update") {
        // Only at each doubling, since an agent can cause as many as it likes.
        dropped += 1;
        if (Number.isInteger(Math.log2(dropped))) {
          yield* Effect.logDebug("Dropped what an agent in a VM may not tell the host", {
            method: method.slice(0, 200),
            dropped,
          });
        }
        return NOTHING;
      }
      if (
        Predicate.hasProperty(params, "update") &&
        Predicate.hasProperty(params.update, "sessionUpdate") &&
        SHARED_UPDATES.has(params.update.sessionUpdate)
      ) {
        if (text.length > MAX_SHARED_CHARS) {
          return yield* protocolError("The agent in this VM sent a list that is too long.");
        }
        // Holds up only what this agent says next.
        sharedUpdates += 1;
        if (sharedUpdates > FREE_SHARED_UPDATES) yield* Effect.sleep("250 millis");
      }
      const notice =
        prompted && Predicate.hasProperty(params, "update") && Predicate.isObject(params.update)
          ? options.login?.notice?.({ ...params.update })
          : undefined;
      if (notice !== undefined) {
        const content = { type: "text", text: `\n\n${notice}\n\n` };
        const update = { sessionUpdate: "agent_message_chunk", content };
        const said = { ...pickKeys(params ?? {}, new Set(["sessionId"])), update };
        return { on: message({ method, params: hostIds.update(said) }) };
      }
      const shown = calls === undefined ? params : yield* calls.update(params, prompted);
      if (shown === undefined) return NOTHING;
      return { on: message({ method, params: hostIds.update(shown) }) };
    }),
  };
};
