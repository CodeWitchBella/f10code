// oxlint-disable effecttsgo/node-builtin-import -- A plain HTTPS server beside the harness, like the page and probe scripts.
/**
 * Stands in for Anthropic's API in `vp run vm:prove --scripted-claude`: it reads the prompts
 * vm-prove.ts writes and answers with the tool calls they ask for, so a run needs no login and no
 * model's goodwill. Its key and certificate last one run, and only the server under test trusts
 * the certificate (NODE_EXTRA_CA_CERTS): nothing here ships in a release.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";

interface JsonSchema {
  readonly type?: string;
  readonly enum?: ReadonlyArray<unknown>;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
}
interface Block {
  readonly type: string;
  readonly text?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly id?: string;
}
interface Message {
  readonly role: string;
  readonly content: string | ReadonlyArray<Block>;
}
interface MessagesRequest {
  readonly model?: string;
  readonly stream?: boolean;
  readonly messages: ReadonlyArray<Message>;
  readonly tools?: ReadonlyArray<{ readonly name: string; readonly input_schema: JsonSchema }>;
}

const blocksOf = (message: Message): ReadonlyArray<Block> =>
  typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;

const promptOf = (message: Message | undefined) =>
  (message === undefined ? [] : blocksOf(message))
    .flatMap(({ type, text = "" }) =>
      type === "text" && !text.trimStart().startsWith("<system-reminder>") ? [text] : [],
    )
    .join("\n");

/** What the CLI adds after a tool call is no prompt. */
const isPrompt = (message: Message) =>
  message.role === "user" && !["", "Tool loaded."].includes(promptOf(message).trim());

/** A value a structured output's schema takes: the title and the branch name are asked this way. */
const fit = (schema: JsonSchema, name = ""): unknown => {
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.properties !== undefined) {
    return Object.fromEntries(
      Object.entries(schema.properties).map(([key, value]) => [key, fit(value, key)]),
    );
  }
  switch (schema.type) {
    case "array":
      return [];
    case "boolean":
      return false;
    case "integer":
    case "number":
      return 0;
    default:
      return name === "branch" ? "scripted-proof-file" : "Scripted proof file";
  }
};

const say = (text: string): ReadonlyArray<Block> => [{ type: "text", text }];
const call = (name: string, input: unknown): Block => ({
  type: "tool_use",
  id: `toolu_${NodeCrypto.randomUUID().replaceAll("-", "")}`,
  name,
  input,
});
const bash = (command: string) => [call("Bash", { command, description: "Run it" })];

/** Decides from the last prompt and the tool calls made since. */
const answer = (request: MessagesRequest): ReadonlyArray<Block> => {
  const { messages, tools = [] } = request;
  const structured = tools.find(({ name }) => name === "StructuredOutput");
  if (structured !== undefined) return [call(structured.name, fit(structured.input_schema))];

  const at = messages.findLastIndex(isPrompt);
  const prompt = promptOf(messages[at]);
  const calls = messages
    .slice(at + 1)
    .filter(({ role }) => role === "assistant")
    .flatMap(blocksOf)
    .flatMap(({ type, name = "" }) => (type === "tool_use" ? [name] : []));
  const done = calls.filter((name) => name !== "ToolSearch").length;
  /** Calls a T3 Code tool, which the CLI may want loaded first. */
  const mcp = (tool: string, inputs: ReadonlyArray<unknown>) => {
    const name = tools.find((candidate) => candidate.name.endsWith(`__${tool}`))?.name;
    if (name !== undefined) return inputs.map((input) => call(name, input));
    return calls.includes("ToolSearch")
      ? say(`There is no ${tool}.`)
      : [call("ToolSearch", { query: `select:mcp__t3-code__${tool}`, max_results: 5 })];
  };

  if (prompt.includes("Call the T3 Code tool delegate_task three times")) {
    if (done > 0) return say("done");
    return mcp(
      "delegate_task",
      Array.from(
        prompt.matchAll(/^\d\. isolation '(\w+)', task: "(.*)"$/gmu),
        ([, isolation, task]) => ({ isolation, task, mode: "wait" }),
      ),
    );
  }
  if (prompt.includes("Run these three commands")) {
    const command = Array.from(prompt.matchAll(/^\d\. (.*)$/gmu), ([, line = ""]) => line)[done];
    return command === undefined ? say("done") : bash(command);
  }
  const host = /for exactly the host (\S+), with/u.exec(prompt)?.[1];
  if (host !== undefined) {
    if (done === 0) {
      return mcp("request_secret", [{ host, scheme: "bearer", reason: "A test page needs it." }]);
    }
    return done === 1
      ? bash(`curl -sS -o /dev/null -w '%{http_code}' https://${host}/`)
      : say("200");
  }
  const task = /single word: done\. {2}(.*)/u.exec(prompt)?.[1];
  if (task !== undefined) return done === 0 ? bash(task) : say("done");
  return say(/single word: (\w+)/u.exec(prompt)?.[1] ?? "ok");
};

/** The answer as the Messages API's event stream. */
const events = (message: object, content: ReadonlyArray<Block>, stop_reason: string) => [
  { type: "message_start", message: { ...message, content: [], stop_reason: null } },
  ...content.flatMap((block, index) => [
    {
      type: "content_block_start",
      index,
      content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} },
    },
    {
      type: "content_block_delta",
      index,
      delta:
        block.type === "text"
          ? { type: "text_delta", text: block.text }
          : { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
    },
    { type: "content_block_stop", index },
  ]),
  {
    type: "message_delta",
    delta: { stop_reason, stop_sequence: null },
    usage: { output_tokens: 20 },
  },
  { type: "message_stop" },
];

export interface ScriptedClaude {
  /** The only key it takes, so a turn that works shows that the host's proxy added it. */
  readonly apiKey: string;
  /** For the NODE_EXTRA_CA_CERTS of the server under test. */
  readonly certificate: string;
  readonly close: () => void;
}

/** Listens on 127.0.0.1; its certificate and private key go into `directory`. */
export const startScriptedClaude = async (input: {
  readonly directory: string;
  readonly port: number;
  /** Gets a JSON line per request. */
  readonly log: (line: string) => void;
}): Promise<ScriptedClaude> => {
  const certificate = NodePath.join(input.directory, "scripted-claude.pem");
  const keyFile = NodePath.join(input.directory, "scripted-claude.key");
  // The address is for a server changed to look for the API there (see --scripted-claude).
  const names = "subjectAltName=DNS:api.anthropic.com,IP:127.0.0.1";
  const request = `req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=vm-prove -addext ${names}`;
  NodeChildProcess.execFileSync(
    "openssl",
    [...request.split(" "), "-keyout", keyFile, "-out", certificate],
    { stdio: "ignore" },
  );
  const apiKey = `sk-ant-api03-vm-prove-${NodeCrypto.randomBytes(24).toString("hex")}`;

  const server = NodeHttps.createServer(
    { key: NodeFS.readFileSync(keyFile), cert: NodeFS.readFileSync(certificate) },
    (request, response) => {
      const url = request.url ?? "";
      const json = (status: number, body: object) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const authorized = request.headers["x-api-key"] === apiKey;
        const note = (more: object) => input.log(JSON.stringify({ url, authorized, ...more }));
        if (!url.startsWith("/v1/messages")) {
          note({});
          return json(404, {});
        }
        if (!authorized) {
          note({});
          return json(401, {
            type: "error",
            error: { type: "authentication_error", message: "not the key of this run" },
          });
        }
        if (url.startsWith("/v1/messages/count_tokens")) return json(200, { input_tokens: 10 });
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MessagesRequest;
        const content = answer(body);
        note({
          prompt: promptOf(body.messages.findLast(isPrompt)).slice(0, 80),
          answer: content.map(({ name, text }) => name ?? text),
        });
        const stopReason = content.some(({ type }) => type === "tool_use")
          ? "tool_use"
          : "end_turn";
        const message = {
          id: `msg_${NodeCrypto.randomUUID().replaceAll("-", "")}`,
          type: "message",
          role: "assistant",
          model: body.model,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 20 },
        };
        if (body.stream !== true) {
          return json(200, { ...message, content, stop_reason: stopReason });
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of events(message, content, stopReason)) {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(input.port, "127.0.0.1", () => resolve());
  });
  return {
    apiKey,
    certificate,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};
