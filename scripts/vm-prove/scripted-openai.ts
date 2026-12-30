// oxlint-disable effecttsgo/node-builtin-import -- A plain HTTPS server beside the harness, like scripted-claude.ts.
/**
 * Stands in for ChatGPT in `vp run vm:prove:codex`. A prompt `Run: <command>` gets one shell call,
 * and any other a reply, so a run needs no login and no model. Its key, certificate and login last
 * one run, and only the proof's own server is told of them.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

interface Tool {
  readonly type: string;
  readonly name?: string;
  /** A namespace's. */
  readonly tools?: ReadonlyArray<Tool>;
}
interface Item {
  readonly type: string;
  readonly tools?: ReadonlyArray<Tool>;
  readonly role?: string;
  readonly content?: ReadonlyArray<{ readonly text?: string }>;
  readonly output?: unknown;
}
interface ResponsesRequest {
  readonly model?: string;
  readonly input: ReadonlyArray<Item>;
  readonly tools?: ReadonlyArray<Tool>;
}

/** One request as the scripted server saw it. Never holds the login, only whether it was sent. */
export interface SeenRequest {
  readonly asked: string;
  readonly authorized: boolean;
  readonly session: string | undefined;
  readonly prompt?: string;
  readonly tools?: ReadonlyArray<string>;
  readonly output?: string;
}

const textOf = (item: Item) => (item.content ?? []).map(({ text = "" }) => text).join("\n");

/** Decides from the last prompt and the calls made since. */
const answer = ({ input, tools = [] }: ResponsesRequest) => {
  const at = input.findLastIndex(({ role }) => role === "user");
  const prompt = at < 0 ? "" : textOf(input[at]!);
  const output = input.slice(at + 1).findLast(({ type }) => type.endsWith("_output"))?.output;
  const command = /^Run: (.*)$/mu.exec(prompt)?.[1];
  // Most models get their tools as a first item of the input.
  const offered = [...tools, ...input.flatMap((item) => item.tools ?? [])];
  const names = offered
    .flatMap((tool) => tool.tools ?? [tool])
    .map(({ name, type }) => name ?? type);
  const said = output === undefined ? undefined : JSON.stringify(output);
  if (command === undefined || said !== undefined) {
    const text = said === undefined ? "scripted reply" : `scripted done: ${said}`;
    const item = {
      type: "message",
      role: "assistant",
      id: `msg_${NodeCrypto.randomUUID()}`,
      content: [{ type: "output_text", text }],
    };
    return { prompt, names, output: said, item };
  }
  const id = NodeCrypto.randomUUID();
  const item = names.includes("exec")
    ? {
        type: "custom_tool_call",
        id: `ctc_${id}`,
        call_id: `call_${id}`,
        namespace: "functions",
        name: "exec",
        input: `text(await tools.exec_command(${JSON.stringify({ cmd: command })}));`,
      }
    : {
        type: "function_call",
        id: `fc_${id}`,
        call_id: `call_${id}`,
        ...(names.includes("exec_command")
          ? { name: "exec_command", arguments: JSON.stringify({ cmd: command }) }
          : { name: "shell_command", arguments: JSON.stringify({ command }) }),
      };
  return { prompt, names, output: said, item };
};

export interface ScriptedOpenAi {
  /** What only the host may hold; a request without both is refused. */
  readonly accessToken: string;
  readonly accountId: string;
  readonly port: number;
  /** The CA certificate, in PEM, that the server under test trusts for this address alone. */
  readonly certificate: string;
  readonly seen: ReadonlyArray<SeenRequest>;
  readonly close: () => void;
}

/** Listens on a free port of 127.0.0.1; its certificate and private key go into `directory`. */
export const startScriptedOpenAi = async (directory: string): Promise<ScriptedOpenAi> => {
  const certificateFile = NodePath.join(directory, "scripted-openai.pem");
  const keyFile = NodePath.join(directory, "scripted-openai.key");
  const request =
    "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=vm-prove -addext subjectAltName=IP:127.0.0.1";
  NodeChildProcess.execFileSync(
    "openssl",
    [...request.split(" "), "-keyout", keyFile, "-out", certificateFile],
    { stdio: "ignore" },
  );
  const certificate = NodeFS.readFileSync(certificateFile, "utf8");
  const accessToken = `vm-prove-access-${NodeCrypto.randomBytes(24).toString("hex")}`;
  const accountId = `vm-prove-account-${NodeCrypto.randomBytes(12).toString("hex")}`;
  const seen: Array<SeenRequest> = [];

  const server = NodeHttps.createServer(
    { key: NodeFS.readFileSync(keyFile), cert: certificate },
    (request, response) => {
      const chunks: Array<Buffer> = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const { headers } = request;
        const asked = `${request.method} ${request.url}`;
        const authorized =
          headers.authorization === `Bearer ${accessToken}` &&
          headers["chatgpt-account-id"] === accountId;
        const session = [headers["session_id"] ?? headers["session-id"]].flat()[0];
        const json = (status: number, body: object) => {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify(body));
        };
        if (!authorized || asked !== "POST /backend-api/codex/responses") {
          seen.push({ asked, authorized, session });
          return json(authorized ? 404 : 401, { error: { message: "not in the script" } });
        }
        const raw = Buffer.concat(chunks);
        const body =
          headers["content-encoding"] === "zstd" ? NodeZlib.zstdDecompressSync(raw) : raw;
        const { prompt, names, output, item } = answer(
          JSON.parse(body.toString("utf8")) as ResponsesRequest,
        );
        seen.push({
          asked,
          authorized,
          session,
          prompt: prompt.slice(0, 200),
          tools: names,
          ...(output === undefined ? {} : { output: output.slice(0, 600) }),
        });
        const id = `resp_${NodeCrypto.randomUUID()}`;
        const usage = {
          input_tokens: 10,
          input_tokens_details: null,
          output_tokens: 20,
          output_tokens_details: null,
          total_tokens: 30,
        };
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of [
          { type: "response.created", response: { id } },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response: { id, usage } },
        ]) {
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
        response.end();
      });
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  return {
    accessToken,
    accountId,
    port: typeof address === "object" && address !== null ? address.port : 0,
    certificate,
    seen,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
};
