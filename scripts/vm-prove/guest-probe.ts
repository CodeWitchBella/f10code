// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Runs inside the VM guest, where only Node is installed.
/**
 * `vp run vm:prove` copies this file into a VM thread's guest through the thread's terminal and
 * runs `node guest-probe.ts <probe> <nonce> <input.json>` there, as the agent's user. Each run
 * prints one framed line with what it observed; the host decides what passes. Secrets never
 * come in: the host sends a rolling hash and a SHA-256 per secret, and only counts come back.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

export interface Needle {
  readonly label: string;
  readonly length: number;
  readonly rolling: number;
  readonly sha256: string;
}

// Rabin-Karp over bytes; every intermediate product stays below 2^53.
const MODULUS = 2_147_483_647;
const BASE = 257;

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");

export function needleFor(label: string, value: string): Needle {
  const bytes = Buffer.from(value, "utf8");
  let rolling = 0;
  for (const byte of bytes) rolling = (rolling * BASE + byte) % MODULUS;
  return { label, length: bytes.length, rolling, sha256: sha256(bytes) };
}

/** How often each needle's exact bytes occur in `data`. */
export function countNeedles(data: Uint8Array, needles: ReadonlyArray<Needle>) {
  const counts = new Map(needles.map((needle) => [needle.label, 0]));
  const byLength = Map.groupBy(needles, (needle) => needle.length);
  for (const [length, group] of byLength) {
    if (length === 0 || length > data.length) continue;
    const byRolling = Map.groupBy(group, (needle) => needle.rolling);
    let power = 1;
    for (let index = 1; index < length; index++) power = (power * BASE) % MODULUS;
    let rolling = 0;
    for (let index = 0; index < length; index++)
      rolling = (rolling * BASE + data[index]!) % MODULUS;
    for (let start = 0; ; start++) {
      const candidates = byRolling.get(rolling);
      if (candidates !== undefined) {
        const digest = sha256(data.subarray(start, start + length));
        for (const needle of candidates) {
          if (needle.sha256 === digest) counts.set(needle.label, counts.get(needle.label)! + 1);
        }
      }
      if (start + length >= data.length) break;
      const leaving = (data[start]! * power) % MODULUS;
      rolling =
        ((((rolling - leaving + MODULUS) % MODULUS) * BASE) % MODULUS) + data[start + length]!;
      rolling %= MODULUS;
    }
  }
  return counts;
}

const countText = (data: Buffer, text: string) => {
  let count = 0;
  for (let at = data.indexOf(text); at !== -1; at = data.indexOf(text, at + 1)) count++;
  return count;
};

const errorCode = (error: unknown) =>
  error instanceof Error ? ((error as NodeJS.ErrnoException).code ?? error.message) : String(error);

const processes = () =>
  NodeFS.readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .map((pid) => {
      const read = (file: string) => {
        try {
          return NodeFS.readFileSync(`/proc/${pid}/${file}`);
        } catch {
          return undefined;
        }
      };
      return {
        pid,
        comm: read("comm")?.toString().trim() ?? "?",
        environ: read("environ"),
        cmdline: read("cmdline"),
      };
    });

function* walk(directory: string): Generator<string> {
  let entries: Array<NodeFS.Dirent>;
  try {
    entries = NodeFS.readdirSync(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

const MAX_FILE_BYTES = 64 * 1024 * 1024;

interface SearchInput {
  readonly roots: ReadonlyArray<string>;
  readonly needles: ReadonlyArray<Needle>;
  /** Public markers such as token prefixes, base64 so the probe's input file never holds them. */
  readonly texts: ReadonlyArray<{ readonly label: string; readonly base64: string }>;
}

/** Files under `roots` plus every readable process environment and command line. */
function search(input: SearchInput) {
  const hits: Record<string, { count: number; places: Array<string> }> = {};
  const record = (label: string, count: number, place: string) => {
    const hit = (hits[label] ??= { count: 0, places: [] });
    hit.count += count;
    if (count > 0 && hit.places.length < 8) hit.places.push(place);
  };
  for (const label of [...input.needles, ...input.texts].map((entry) => entry.label)) {
    record(label, 0, "");
  }
  const texts = input.texts.map(({ label, base64 }) => ({
    label,
    text: Buffer.from(base64, "base64").toString("utf8"),
  }));
  const scan = (data: Buffer, place: string) => {
    for (const [label, count] of countNeedles(data, input.needles)) record(label, count, place);
    for (const { label, text } of texts) record(label, countText(data, text), place);
  };
  const files = { scanned: 0, bytes: 0, unreadable: 0, tooLarge: [] as Array<string> };
  for (const root of input.roots) {
    for (const file of walk(root)) {
      try {
        if (NodeFS.statSync(file).size > MAX_FILE_BYTES) {
          files.tooLarge.push(file);
          continue;
        }
        const data = NodeFS.readFileSync(file);
        files.scanned++;
        files.bytes += data.length;
        scan(data, file);
      } catch {
        files.unreadable++;
      }
    }
  }
  const procs = { total: 0, environReadable: [] as Array<string>, environUnreadable: 0 };
  for (const guestProcess of processes()) {
    const { pid, comm, environ, cmdline } = guestProcess;
    procs.total++;
    if (environ === undefined) procs.environUnreadable++;
    else {
      procs.environReadable.push(`${comm}(${pid})`);
      scan(environ, `/proc/${pid}/environ (${comm})`);
    }
    if (cmdline !== undefined) scan(cmdline, `/proc/${pid}/cmdline (${comm})`);
  }
  return { hits, files, processes: procs };
}

const CREDENTIAL_NAME = /token|secret|passw|api_?key|credential|askpass|auth_sock|auth/i;

interface InspectInput {
  readonly paths: ReadonlyArray<string>;
  readonly placeholder: string;
}

/** What the guest can see of the machine: paths, mounts, disks, interfaces, credential-like env. */
function inspect(input: InspectInput) {
  const credentialEnv: Array<{ process: string; name: string; placeholder: boolean }> = [];
  for (const { pid, comm, environ } of processes()) {
    if (environ === undefined) continue;
    for (const entry of environ.toString().split("\0")) {
      const separator = entry.indexOf("=");
      const name = entry.slice(0, separator);
      if (separator <= 0 || !CREDENTIAL_NAME.test(name)) continue;
      credentialEnv.push({
        process: `${comm}(${pid})`,
        name,
        placeholder: entry.slice(separator + 1) === input.placeholder,
      });
    }
  }
  return {
    paths: input.paths.map((path) => {
      try {
        NodeFS.lstatSync(path);
        return { path, exists: true };
      } catch (error) {
        return { path, exists: errorCode(error) !== "ENOENT" };
      }
    }),
    mounts: NodeFS.readFileSync("/proc/self/mounts", "utf8")
      .trim()
      .split("\n")
      .map((line) => {
        const [source = "", target = "", type = "", options = ""] = line.split(" ");
        return { source, target, type, options: options.split(",") };
      }),
    blockDevices: NodeFS.readdirSync("/sys/block"),
    interfaces: NodeFS.readdirSync("/sys/class/net"),
    credentialEnv,
  };
}

interface ConnectInput {
  readonly dns: ReadonlyArray<string>;
  readonly tcp: ReadonlyArray<{ readonly host: string; readonly port: number }>;
  readonly vsock: ReadonlyArray<number>;
  /** Raw requests written to a guest loopback port: the proxy forwarders listen on 3128 and 80. */
  readonly http: ReadonlyArray<{
    readonly label: string;
    readonly port: number;
    readonly raw: string;
  }>;
  /** URLs fetched with Node's built-in `fetch`, which goes out only through the proxy variables. */
  readonly fetch?: ReadonlyArray<string>;
}

const tcpConnect = (host: string, port: number) =>
  new Promise<string>((resolve) => {
    const socket = NodeNet.connect({ host, port });
    socket.setTimeout(3_000, () => {
      socket.destroy();
      resolve("timeout");
    });
    socket.once("connect", () => {
      socket.destroy();
      resolve("connected");
    });
    socket.once("error", (error) => resolve(errorCode(error)));
  });

const fetchStatus = (url: string) =>
  fetch(url, { signal: AbortSignal.timeout(20_000) }).then(
    async (response) => {
      await response.body?.cancel();
      return response.status;
    },
    (error: unknown) => errorCode(error instanceof Error && error.cause ? error.cause : error),
  );

/** The status code of the response head, or why none came. */
const httpStatus = (port: number, raw: string) =>
  new Promise<number | string>((resolve) => {
    const socket = NodeNet.connect({ host: "127.0.0.1", port });
    let head = "";
    socket.setTimeout(20_000, () => {
      socket.destroy();
      resolve("timeout");
    });
    socket.once("connect", () => socket.write(raw));
    socket.on("data", (chunk) => {
      head += chunk.toString("latin1");
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(head);
      if (status !== null || head.length > 4096) {
        socket.destroy();
        resolve(status === null ? "unparseable" : Number(status[1]));
      }
    });
    socket.once("error", (error) => resolve(errorCode(error)));
    socket.once("close", () => resolve("closed"));
  });

async function connect(input: ConnectInput) {
  return {
    dns: await Promise.all(
      input.dns.map((host) =>
        NodeDnsPromises.lookup(host).then(
          (address) => ({ host, outcome: `resolved ${address.address}` }),
          (error: unknown) => ({ host, outcome: errorCode(error) }),
        ),
      ),
    ),
    tcp: await Promise.all(
      input.tcp.map(async (target) => ({
        ...target,
        outcome: await tcpConnect(target.host, target.port),
      })),
    ),
    // Node has no AF_VSOCK; socat exits 0 only when the host side accepted the connection.
    vsock: input.vsock.map((port) => {
      const result = NodeChildProcess.spawnSync(
        "socat",
        ["-T", "3", "-u", "OPEN:/dev/null", `VSOCK-CONNECT:2:${port}`],
        { encoding: "utf8", timeout: 10_000 },
      );
      return {
        port,
        // socat's last line ends in the connect error, after its timestamp and socket details.
        outcome:
          result.status === 0
            ? "connected"
            : (result.stderr.trim().split("\n").at(-1) ?? "").replace(/^.*\): /, ""),
      };
    }),
    http: await Promise.all(
      input.http.map(async ({ label, port, raw }) => ({
        label,
        status: await httpStatus(port, raw),
      })),
    ),
    fetch: await Promise.all(
      (input.fetch ?? []).map(async (url) => ({ url, status: await fetchStatus(url) })),
    ),
  };
}

interface RunInput {
  readonly commands: ReadonlyArray<{
    readonly label: string;
    readonly argv: ReadonlyArray<string>;
    readonly cwd: string;
  }>;
}

function run(input: RunInput) {
  return input.commands.map(({ label, argv, cwd }) => {
    const [command = "", ...args] = argv;
    const result = NodeChildProcess.spawnSync(command, args, {
      cwd,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return {
      label,
      exitCode: result.status,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`.slice(-4_000),
    };
  });
}

interface McpInput {
  readonly url: string;
  readonly calls: ReadonlyArray<string>;
}

/** The last JSON-RPC message of a JSON or SSE response body. */
const jsonRpcMessage = (body: string): unknown => {
  const data = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  const text = data.at(-1) ?? body;
  try {
    return JSON.parse(text);
  } catch {
    return { unparsed: body.slice(0, 500) };
  }
};

async function mcp(input: McpInput) {
  let sessionId: string | null = null;
  const send = async (message: object) => {
    const response = await fetch(input.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
      signal: AbortSignal.timeout(30_000),
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const body = await response.text();
    return { status: response.status, message: body === "" ? null : jsonRpcMessage(body) };
  };
  const initialize = await send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "vm-prove", version: "1" },
    },
  });
  if (initialize.status !== 200) return { initialize, tools: null, calls: [] };
  await send({ method: "notifications/initialized" });
  const list = await send({ id: 2, method: "tools/list" });
  const tools = (list.message as { result?: { tools?: Array<{ name: string }> } } | null)?.result
    ?.tools;
  const calls = [];
  for (const [index, name] of input.calls.entries()) {
    const call = await send({
      id: 3 + index,
      method: "tools/call",
      params: { name, arguments: {} },
    });
    calls.push({ name, status: call.status, message: call.message });
  }
  return {
    initialize: { status: initialize.status },
    tools: tools?.map((tool) => tool.name) ?? null,
    calls,
  };
}

const PROBES = {
  search: (input: SearchInput) => search(input),
  inspect: (input: InspectInput) => inspect(input),
  connect,
  run,
  mcp,
};
export type GuestProbes = typeof PROBES;

if (import.meta.main) {
  const [name = "", nonce = "", inputPath = ""] = process.argv.slice(2);
  let result: unknown;
  try {
    const probe = PROBES[name as keyof GuestProbes] as (input: unknown) => unknown;
    const input: unknown = JSON.parse(NodeFS.readFileSync(inputPath, "utf8"));
    // It names host paths, which a later search must not find in the guest.
    NodeFS.rmSync(inputPath, { force: true });
    result = await probe(input);
  } catch (error) {
    result = { probeError: error instanceof Error ? error.message : String(error) };
  }
  const framed = Buffer.from(JSON.stringify(result)).toString("base64");
  process.stdout.write(`\n${nonce}:${name}:${framed}:END\n`);
}
