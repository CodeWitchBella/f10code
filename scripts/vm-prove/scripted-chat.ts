// oxlint-disable effecttsgo/node-builtin-import -- A plain HTTPS server beside the harness, like scripted-openai.ts.
/**
 * A model provider for `vm:prove:acp` that speaks OpenAI's chat completions, as most of OpenCode's
 * do. It does what the last message says, one line at a time (`CALL: <tool> <json>`), and then gives
 * back what the tools answered. It keeps every request, so that the proof can say what a model saw.
 */
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";

interface ChatMessage {
  readonly role: string;
  readonly content?: string | ReadonlyArray<{ readonly text?: string }> | null;
}
interface ChatRequest {
  readonly model: string;
  readonly messages: ReadonlyArray<ChatMessage>;
  readonly tools?: ReadonlyArray<{ readonly function: { readonly name: string } }>;
}

export interface SeenChat {
  readonly model: string;
  readonly tools: ReadonlyArray<string>;
  /** All that the model was sent. */
  readonly body: string;
  /** The last message from the user. */
  readonly prompt: string;
  readonly authorization: string;
  readonly at: number;
}

/** What it fails with instead, when a message says `FAIL: <name>`. */
const FAILURES: Readonly<Record<string, readonly [status: number, type: string]>> = {
  auth: [401, "invalid_api_key"],
  free: [429, "FreeUsageLimitError"],
  limit: [429, "rate_limit_exceeded"],
  quota: [402, "insufficient_quota"],
};

const textOf = ({ content }: ChatMessage) =>
  typeof content === "string" ? content : (content ?? []).map(({ text }) => text ?? "").join("\n");

/** Listens on a free port of 127.0.0.1. What `other` answers, it doesn't answer itself. */
export const startScriptedChat = async (
  tls: NodeHttps.ServerOptions,
  other: (route: string, body: string) => Promise<string | undefined> = async () => undefined,
) => {
  const seen: Array<SeenChat> = [];
  const reports: Array<string> = [];

  const answer = (request: ChatRequest, response: NodeHttp.ServerResponse) => {
    const last = request.messages.findLastIndex(({ role }) => role === "user");
    const prompt = textOf(request.messages[last] ?? { role: "user" });
    const failure = FAILURES[/^FAIL: (\w+)$/mu.exec(prompt)?.[1] ?? ""];
    if (failure !== undefined) {
      const [status, type] = failure;
      response.writeHead(status, { "content-type": "application/json", "retry-after": "4000" });
      return response.end(
        JSON.stringify({ error: { type, code: type, message: `scripted ${type}` } }),
      );
    }
    const calls = [...prompt.matchAll(/^CALL: (\S+) (.*)$/gmu)];
    const outputs = request.messages.slice(last + 1).filter(({ role }) => role === "tool");
    const [, name, input] = (request.tools !== undefined && calls[outputs.length]) || [];
    const delta =
      name === undefined
        ? {
            role: "assistant",
            content: calls.length === 0 ? "scripted reply" : JSON.stringify(outputs.map(textOf)),
          }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: `call_${NodeCrypto.randomUUID()}`,
                type: "function",
                function: { name, arguments: input },
              },
            ],
          };
    const chunk = (choice: object) =>
      `data: ${JSON.stringify({
        id: "scripted",
        object: "chat.completion.chunk",
        created: 1,
        model: request.model,
        choices: [{ index: 0, ...choice }],
      })}\n\n`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      `${chunk({ delta, finish_reason: null })}${chunk({ delta: {}, finish_reason: name === undefined ? "stop" : "tool_calls" })}data: [DONE]\n\n`,
    );
  };

  const server = NodeHttps.createServer(tls, (request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks).toString();
      const own = await other(request.url ?? "", body);
      if (own !== undefined) return response.end(own);
      if (request.url === "/report") {
        reports.push(body);
        return response.end();
      }
      if (!request.url?.endsWith("/chat/completions")) return response.writeHead(404).end("{}");
      const chat = JSON.parse(body) as ChatRequest;
      seen.push({
        model: chat.model,
        tools: (chat.tools ?? []).map((tool) => tool.function.name).toSorted(),
        body,
        prompt: textOf(chat.messages.findLast(({ role }) => role === "user") ?? { role: "user" }),
        authorization: request.headers.authorization ?? "",
        // oxlint-disable-next-line effecttsgo/global-date -- when a request came, outside any fiber.
        at: Date.now(),
      });
      return answer(chat, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    seen,
    /** What a login VM said of itself. */
    reports,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};
