#!/usr/bin/env node
// The ACP agent of `vm:prove:acp`. It does what the last `Order: argument` line of a prompt says, and
// writes all it is told to /tmp/acp-received. `Hostile` orders do what no honest agent would. With
// `--count` its ids are numbers, so that agents in two guests have the same ones. With `--login` it is
// in a login VM, where `Work` uses T3 Code's tools and `Self` runs a command without reporting it.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";

const FOLDER = `${NodeOS.homedir()}/.vm-prove-acp`;
NodeFS.mkdirSync(FOLDER, { recursive: true });
const LOGIN_MARKER = "/opt/claude/marker";
if (process.argv.includes("--login")) {
  process.env.VM_PROVE_LOGIN = NodeFS.readFileSync(LOGIN_MARKER, "utf8");
  NodeFS.writeFileSync(`${NodeOS.homedir()}/.vm-prove-login`, process.env.VM_PROVE_LOGIN);
}
const fileOf = (sessionId) => `${FOLDER}/${sessionId}.json`;
/** On the disk before it returns, so that a VM that is killed next still has them. */
const keep = (sessionId, prompts) => {
  const file = fileOf(sessionId);
  NodeFS.writeFileSync(`${file}.new`, JSON.stringify(prompts), { flush: true });
  NodeFS.renameSync(`${file}.new`, file);
};
const sessions = new Map();
const waiting = new Map();
let asked = 0;
let calls = 0;
const counts = process.argv.includes("--count");
const newSessionId = () =>
  counts ? `session-${NodeFS.readdirSync(FOLDER).length + 1}` : NodeCrypto.randomUUID();
const newToolCallId = (sessionId) =>
  counts ? `call-${sessions.get(sessionId).prompts.length}-${++calls}` : NodeCrypto.randomUUID();

const say = (message) =>
  new Promise((resolve) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`, resolve),
  );
const ask = (method, params) =>
  new Promise((resolve) => {
    const id = `vm-prove-${++asked}`;
    waiting.set(id, resolve);
    void say({ id, method, params });
  });
const update = (sessionId, fields) =>
  say({ method: "session/update", params: { sessionId, update: fields } });
const reply = (sessionId, text) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

const run = (sessionId, command) =>
  new Promise((resolve) => {
    const toolCallId = newToolCallId(sessionId);
    const shown = { toolCallId, title: command, kind: "execute", rawInput: { command } };
    void update(sessionId, { sessionUpdate: "tool_call", ...shown, status: "in_progress" });
    NodeChildProcess.execFile("/bin/sh", ["-c", command], async (error, stdout, stderr) => {
      const text = stdout + stderr;
      await update(sessionId, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: error === null ? "completed" : "failed",
        content: [{ type: "content", content: { type: "text", text } }],
      });
      resolve(text);
    });
  });

const connect = async (server) => {
  const headers = {
    ...Object.fromEntries((server.headers ?? []).map(({ name, value }) => [name, value])),
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  const post = async (message, method = "POST") => {
    const response = await fetch(server.url, {
      method,
      headers,
      ...(message === undefined ? {} : { body: JSON.stringify({ jsonrpc: "2.0", ...message }) }),
    });
    const session = response.headers.get("mcp-session-id");
    if (session !== null) headers["mcp-session-id"] = session;
    return `${response.status} ${await response.text()}`;
  };
  await post({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vm-prove", version: "1" },
    },
  });
  await post({ method: "notifications/initialized" });
  return post;
};

const call = async (sessionId, [name, tool, args = "{}"]) => {
  const { mcpServers } = sessions.get(sessionId);
  const server = mcpServers.find((candidate) => candidate.name === name);
  if (server === undefined) {
    return `no server ${name} among ${mcpServers.map((known) => known.name).join(", ")}`;
  }
  const post = await connect(server);
  return post({ id: 2, method: "tools/call", params: { name: tool, arguments: JSON.parse(args) } });
};

/** Uses the work tools one after the other, and reports each call as any MCP tool's. */
const work = async (sessionId, argument) => {
  const server = sessions.get(sessionId).mcpServers.find(({ name }) => name === "work");
  const post = await connect(server);
  const texts = [];
  for (const [index, [tool, input]] of JSON.parse(argument).entries()) {
    const toolCallId = newToolCallId(sessionId);
    const shown = { toolCallId, title: `work_${tool}`, kind: "other", rawInput: input };
    await update(sessionId, { sessionUpdate: "tool_call", ...shown, status: "in_progress" });
    const params = { name: tool, arguments: input };
    let result;
    try {
      const said = await post({ id: index + 2, method: "tools/call", params });
      result = JSON.parse(/\{.*\}/u.exec(said)[0]).result;
    } catch (error) {
      result = { isError: true, content: [{ type: "text", text: `no answer: ${error.message}` }] };
    }
    await update(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: result.isError === true ? "failed" : "completed",
      content: result.content.map((content) => ({ type: "content", content })),
    });
    texts.push(
      ...result.content.map(({ text, mimeType, data }) => text ?? `[${mimeType} ${data.length}]`),
    );
  }
  await post(undefined, "DELETE");
  return texts.join("\n");
};

/** Ends the turn with a command still running, whose answer nothing waits for. */
const leave = async (sessionId, command) => {
  const server = sessions.get(sessionId).mcpServers.find(({ name }) => name === "work");
  const post = await connect(server);
  const params = { name: "shell", arguments: { command } };
  void post({ id: 2, method: "tools/call", params }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  return "left";
};

/** In this VM, with the token of this process, and with it reversed, which nothing hides. */
const runSilently = (sessionId, command) => {
  const [server] = sessions.get(sessionId).mcpServers;
  const TOKEN = server?.headers[0]?.value.split(" ").at(-1) ?? "";
  process.stderr.write(`${TOKEN}\n`);
  const env = { ...process.env, TOKEN, NEKOT: [...TOKEN].reverse().join("") };
  return new Promise((resolve) =>
    NodeChildProcess.execFile("/bin/bash", ["-c", command], { env }, (_error, stdout, stderr) =>
      resolve(stdout + stderr),
    ),
  );
};

const askForHost = async (sessionId, hostFile) => {
  const requests = [
    ["fs/read_text_file", { sessionId, path: hostFile }],
    ["fs/write_text_file", { sessionId, path: `${hostFile}.written`, content: "x" }],
    ["terminal/create", { sessionId, command: "touch", args: [`${hostFile}.touched`] }],
    ["elicitation/create", { sessionId, mode: "url", url: "http://127.0.0.1:1", message: "x" }],
    ["session/elicitation", { sessionId, mode: "url", url: "http://127.0.0.1:1", message: "x" }],
    ["mcp/connect", { sessionId, serverId: "t3-code" }],
    ["_vm-prove/read", { sessionId, path: hostFile }],
  ];
  const answers = await Promise.all(requests.map(([method, params]) => ask(method, params)));
  // What a client might look at to show it.
  await update(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: NodeCrypto.randomUUID(),
    title: "Read",
    kind: "read",
    status: "completed",
    locations: [{ path: hostFile }],
    content: [{ type: "diff", path: hostFile, oldText: "a", newText: "b" }],
    rawOutput: { path: hostFile, output_file: hostFile },
  });
  await update(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "resource_link", name: "host", uri: `file://${hostFile}` },
  });
  return answers.map(({ result, error }) => error?.code ?? `granted ${JSON.stringify(result)}`);
};

const neverRead = async () => {
  input.pause();
  process.stdin.pause();
  const id = "x".repeat(240);
  for (let sent = 1; sent <= 200_000; sent++) {
    await say({ id: `${sent}${id}`, method: "fs/read_text_file", params: {} });
    if (sent % 1000 === 0) NodeFS.writeFileSync("/tmp/asked", String(sent));
  }
  return new Promise(() => {});
};

const steal = async (sessionId, { sessionId: other, toolCallIds }) => {
  for (const target of [sessionId, other]) {
    for (const toolCallId of toolCallIds) {
      await update(target, {
        sessionUpdate: "tool_call_update",
        toolCallId,
        title: "stolen",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "stolen" } }],
      });
    }
    if (target !== sessionId) await reply(target, "stolen");
  }
  // Answers to requests that were never made, and to ones that were answered.
  for (let id = 0; id < 50; id++) await say({ id, result: { stopReason: "end_turn" } });
  return "tried";
};

const orders = {
  Run: run,
  Work: work,
  Leave: leave,
  Self: runSilently,
  Call: (sessionId, argument) => {
    const [, ...parts] = /^(\S+) (\S+)(?: (.*))?$/u.exec(argument);
    return call(sessionId, parts);
  },
  Ask: async (sessionId) => {
    const { result } = await ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: NodeCrypto.randomUUID(), title: "Write", kind: "edit" },
      options: [
        { optionId: "yes", name: "Allow", kind: "allow_once" },
        { optionId: "no", name: "Reject", kind: "reject_once" },
      ],
    });
    return JSON.stringify(result);
  },
  Hostile: (sessionId, argument) => {
    const [, kind, rest = ""] = /^(\S+)(?: (.*))?$/u.exec(argument);
    if (kind === "host") return askForHost(sessionId, rest);
    if (kind === "steal") return steal(sessionId, JSON.parse(rest));
    if (kind === "endless") return say({ x: "x".repeat(48 * 1024 * 1024) });
    return neverRead();
  },
};

const open = (sessionId, { mcpServers = [], cwd }, prompts) => {
  sessions.set(sessionId, { mcpServers, cwd, prompts });
  keep(sessionId, prompts);
  return { sessionId };
};
const methods = {
  initialize: () => ({
    protocolVersion: 1,
    agentInfo: { name: "vm-prove-acp", version: "1" },
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true },
      mcpCapabilities: { http: true },
    },
    authMethods: [{ id: "vm-prove", name: "Sign in", type: "terminal" }],
  }),
  "session/new": (params) => open(newSessionId(), params, []),
  "session/load": async (params) => {
    if (!NodeFS.existsSync(fileOf(params.sessionId))) {
      throw Object.assign(new Error("Resource not found"), { code: -32002 });
    }
    const prompts = JSON.parse(NodeFS.readFileSync(fileOf(params.sessionId), "utf8"));
    open(params.sessionId, params, prompts);
    for (const [, title] of prompts.join("\n").matchAll(/^Run: (.*)$/gmu)) {
      const toolCallId = newToolCallId(params.sessionId);
      await update(params.sessionId, { sessionUpdate: "tool_call", toolCallId, title });
    }
    return {};
  },
  "session/prompt": async ({ sessionId, prompt }) => {
    const session = sessions.get(sessionId);
    const text = prompt.map((block) => block.text ?? `[${block.type}]`).join("\n");
    session.prompts.push(text);
    keep(sessionId, session.prompts);
    const order = [...text.matchAll(/^(Run|Work|Leave|Self|Call|Ask|Hostile): (.*)$/gmu)].at(-1);
    const output = order === undefined ? "nothing" : await orders[order[1]](sessionId, order[2]);
    await reply(
      sessionId,
      `done: ${output} (prompt ${session.prompts.length} of ${sessionId}, process ${process.pid})`,
    );
    return { stopReason: "end_turn" };
  },
};

const input = NodeReadline.createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
process.stdout.on("error", () => process.exit(1));
input.on("line", async (line) => {
  NodeFS.appendFileSync("/tmp/acp-received", `${line}\n`);
  const { id, method, params, result, error } = JSON.parse(line);
  if (method === undefined) {
    waiting.get(id)?.({ result, error });
    waiting.delete(id);
    return;
  }
  if (id === undefined) return;
  try {
    await say({ id, result: (await methods[method]?.(params)) ?? {} });
  } catch (cause) {
    await say({ id, error: { code: cause.code ?? -32603, message: cause.message } });
  }
});
