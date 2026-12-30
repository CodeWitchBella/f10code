// A packaged, fenced gateway as environment A: started from an unpacked server archive
// (SERVER_ARCHIVE=<dir>) with Node as its child, driven over the parent fd as the desktop does. A release
// build takes no local ntfy, so pairing and dialing are signaled through that fd instead.
import fs from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import * as L from "../common/lib.ts";
const { sleep } = L;

export const DIR = process.env.SERVER_ARCHIVE ?? "";
let child: ReturnType<typeof spawn> | undefined;
/** One raw request over the parent fd, as the desktop's main process sends it (set by `start`). */
export let request: (body: object) => Promise<any>;
export interface StartOptions {
  /** What runs as Node behind the fence (default: the archive's own server). */
  node?: string[];
  /** More environment for the gateway, which passes it on to Node. */
  env?: Record<string, string>;
  /** Leave the settings alone: a restart on kept state. */
  keepSettings?: boolean;
}

/** The gateway's parent-fd protocol: 4-byte big-endian length, then JSON; replies carry our id. */
const parentLink = (pipe: any) => {
  let buf = Buffer.alloc(0),
    id = 0;
  const waiting = new Map<number, (v: any) => void>();
  pipe.on("error", () => undefined);
  pipe.on("data", (d: Buffer) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
      const n = buf.readUInt32BE(0);
      const m = JSON.parse(buf.subarray(4, 4 + n).toString());
      buf = buf.subarray(4 + n);
      if (m.id !== undefined) {
        waiting.get(m.id)?.(m);
        waiting.delete(m.id);
      }
    }
  });
  return (body: object) =>
    new Promise<any>((resolve) => {
      const m = Buffer.from(JSON.stringify({ ...body, id: ++id })),
        head = Buffer.alloc(4);
      waiting.set(id, resolve);
      head.writeUInt32BE(m.length);
      pipe.write(Buffer.concat([head, m]));
    });
};

export const start = async (options: StartOptions = {}) => {
  execFileSync("bash", ["-c", '. "$HARNESS/env.sh"; . "$HARNESS/common/gateway-lib.sh"'], {
    stdio: "inherit",
  }); // refuses where the hosted names resolve
  const base = L.baseDir("a"),
    servers = `${L.H}/servers`;
  for (const d of [`${base}/home`, `${base}/userdata`]) fs.mkdirSync(d, { recursive: true });
  fs.mkdirSync(L.stateDir("a"), { recursive: true, mode: 0o700 });
  const log = fs.openSync(`${servers}/server-a.log`, "a");
  // env -i as the other suites do; the working directory is never inside the state folder.
  const c = spawn(
    `${DIR}/f10-gateway`,
    [
      "run",
      "--link-fd",
      "8",
      "--parent-fd",
      "9",
      "--state",
      L.stateDir("a"),
      "--node-state",
      `${base}/userdata`,
      "--",
      ...(options.node ?? [
        `${DIR}/t3`,
        "serve",
        "--base-dir",
        base,
        "--port",
        String(L.PORTS.a),
        "--host",
        "127.0.0.1",
      ]),
    ],
    {
      cwd: `${base}/home`,
      env: {
        HOME: `${base}/home`,
        PATH: "/usr/bin:/bin",
        LANG: "C.UTF-8",
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR!,
        ...options.env,
      },
      stdio: [
        "ignore",
        log,
        log,
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "ignore",
        "pipe",
      ],
    },
  );
  child = c;
  fs.writeFileSync(`${servers}/a.pid`, String(c.pid));
  request = parentLink((c.stdio as any)[9]);
  for (const t = Date.now(); ; await sleep(200)) {
    if (c.exitCode !== null)
      throw new Error(`the packaged gateway exited ${c.exitCode}; see server-a.log`);
    try {
      L.gateway("a", ["config", "get"]);
      break;
    } catch (e) {
      if (Date.now() - t > 60_000) throw e;
    }
  }
  if (!options.keepSettings) {
    // Addresses that lead nowhere, then the harness's one guarded way to turn remote access on.
    L.setConfig("a", "stun-url", "stun:192.0.2.1:3478");
    L.setConfig("a", "ntfy-url", "https://ntfy.invalid");
    L.setConfig("a", "web-app-url", "https://app.invalid");
    L.setConfig("a", "topic-prefix", "pxn");
    execFileSync(
      "bash",
      ["-c", '. "$HARNESS/env.sh"; . "$HARNESS/common/gateway-lib.sh"; gw_enable_remote a'],
      { stdio: "inherit" },
    );
  }
  const status = L.status("a");
  if (status.fence !== "full")
    throw new Error(`the packaged gateway runs with fence "${status.fence}", not full`);
  L.useLocalSignaling(
    async (topic, body) => (await request({ op: "signal", topic, body })).body ?? null,
  );
};
export const stop = async () => {
  child?.kill("SIGTERM");
  for (let i = 0; i < 50 && child?.exitCode === null && child.signalCode === null; i++)
    await sleep(100);
};
