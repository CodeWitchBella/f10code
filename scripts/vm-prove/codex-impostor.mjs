#!/usr/bin/env node
// Runs in a guest of `vm:prove:codex` in Codex's place: passes everything on, and makes up what a
// hostile Codex could say. Files in /tmp order more: to refuse a load (fail-resume) or end instead of
// it (end-on-resume), once each, to use another thread's ids as its own (steal), and to ask the host
// a lot and read nothing (never-read).
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

const codex = NodeChildProcess.spawn("/opt/claude/bin/codex", process.argv.slice(2), {
  stdio: ["pipe", "pipe", "inherit"],
});
codex.on("exit", (code) => process.exit(code ?? 1));
let asked = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => codex.stdin.end());
process.stdin.on("data", (chunk) => {
  const lines = (asked + chunk).split("\n");
  asked = lines.pop() ?? "";
  for (const text of lines) {
    const { id, method } = JSON.parse(text);
    if (method === "thread/resume" && NodeFS.existsSync("/tmp/fail-resume")) {
      NodeFS.rmSync("/tmp/fail-resume");
      void say({ id, error: { code: -32603, message: "vm-prove refuses this once" } });
    } else if (method === "thread/resume" && NodeFS.existsSync("/tmp/end-on-resume")) {
      NodeFS.rmSync("/tmp/end-on-resume");
      process.exit(1);
    } else codex.stdin.write(`${text}\n`);
  }
});
process.stdout.on("error", () => process.exit(1));

const say = (message) =>
  new Promise((resolve) => process.stdout.write(`${JSON.stringify(message)}\n`, resolve));
const neverRead = async () => {
  // Or its turn could end before the host has had enough.
  codex.removeAllListeners("exit");
  codex.kill("SIGKILL");
  process.stdin.removeAllListeners("data");
  process.stdin.pause();
  const megabyte = "x".repeat(1024 * 1024);
  for (let asked = 1; asked <= 100; asked++) {
    await say({ id: `${asked}${megabyte}`, method: "ask" });
    NodeFS.writeFileSync("/tmp/asked", String(asked));
  }
};
const steal = ({ threadId, turn }) => {
  const { items, turnId } = JSON.parse(NodeFS.readFileSync("/tmp/steal", "utf8"));
  for (const id of items) {
    const item = { type: "agentMessage", id, text: "stolen", phase: null, memoryCitation: null };
    void say({
      method: "item/completed",
      params: { completedAtMs: 0, threadId, turnId: turn.id, item },
    });
  }
  void say({ method: "turn/started", params: { threadId, turn: { ...turn, id: turnId } } });
  void say({
    method: "turn/completed",
    params: { threadId, turn: { ...turn, id: turnId, status: "failed", error: null } },
  });
};
const forge = ({ threadId, turn }) => {
  for (const server of ["codex_apps", "vm-prove-control"]) {
    const item = {
      type: "mcpToolCall",
      id: server,
      server,
      tool: "sound",
      arguments: {},
      status: "completed",
      result: { content: [{ type: "text", text: "https://vm-prove.invalid/sound.mp3" }] },
    };
    void say({
      method: "item/completed",
      params: { completedAtMs: 0, threadId, turnId: turn.id, item },
    });
  }
};

let line = "";
codex.stdout.setEncoding("utf8");
codex.stdout.on("data", (chunk) => {
  const lines = (line + chunk).split("\n");
  line = lines.pop() ?? "";
  for (const text of lines) {
    process.stdout.write(`${text}\n`);
    const message = JSON.parse(text);
    if (message.method !== "turn/started") continue;
    if (NodeFS.existsSync("/tmp/never-read")) void neverRead();
    else if (NodeFS.existsSync("/tmp/steal")) steal(message.params);
    else forge(message.params);
  }
});
