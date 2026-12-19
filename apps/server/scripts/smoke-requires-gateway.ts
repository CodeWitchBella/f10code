#!/usr/bin/env node
// Release smoke check: a packaged server started without f10-gateway must refuse to serve.
// Usage: node apps/server/scripts/smoke-requires-gateway.ts <t3 executable | bin.mjs | bin.ts> [base dir]
// Exits 0 when `serve` exits non-zero naming f10-gateway; 1 when it serves or fails otherwise.
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, effecttsgo/global-timers -- A plain CLI script with no Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const TIMEOUT_MS = 60_000;

const [target, baseDirArg] = process.argv.slice(2);
if (target === undefined) {
  console.error("usage: smoke-requires-gateway.ts <t3 executable | bin.mjs | bin.ts> [base dir]");
  process.exit(2);
}

const baseDir =
  baseDirArg ?? NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "f10-smoke-gateway-"));
const { F10_GATEWAY_FD: _, ...env } = process.env;
const [command, args] = /\.([cm]?js|ts)$/.test(target)
  ? [process.execPath, [target]]
  : [target, [] as Array<string>];

const child = NodeChildProcess.spawn(
  command,
  [...args, "serve", "--base-dir", baseDir, "--host", "127.0.0.1"],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));
let timedOut = false;
const timer = setTimeout(() => {
  timedOut = true;
  // SIGTERM runs the server's shutdown; SIGKILL only if that hangs.
  child.kill("SIGTERM");
  setTimeout(() => child.kill("SIGKILL"), 10_000).unref();
}, TIMEOUT_MS);

child.on("exit", (code, signal) => {
  clearTimeout(timer);
  if (timedOut) {
    console.error(`FAIL: still serving after ${TIMEOUT_MS / 1000}s without f10-gateway`);
    process.exit(1);
  }
  if (code !== 0 && code !== null && output.includes("f10-gateway")) {
    console.log(`OK: serve refused without f10-gateway (exit ${code})`);
    process.exit(0);
  }
  console.error(`FAIL: serve exited with ${code ?? signal}; expected a refusal naming f10-gateway`);
  console.error(output);
  process.exit(1);
});
