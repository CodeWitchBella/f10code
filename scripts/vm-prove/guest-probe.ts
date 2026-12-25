// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Runs inside the VM guest, where only Node is installed.
/**
 * `vp run vm:prove` copies this file into a VM thread's guest through the thread's terminal and
 * runs `node guest-probe.ts <probe> <nonce> <input.json>` there, as the agent's user. Each run
 * prints one framed line with what it observed; the host decides what passes. Secrets never
 * come in whole: the host sends the first bytes of each, and only counts come back.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";

/** Text to count in the guest, base64 so the probe's own input never holds it. */
export interface Needle {
  readonly label: string;
  readonly base64: string;
  /** A secret's whole length: each match's bytes for that long are hashed for the host. */
  readonly length?: number;
}

/** A real secret: the needle goes to the guest, the hash stays on the host to match against. */
export interface Secret {
  readonly needle: Needle;
  readonly sha256: string;
}

const SECRET_PIECE_BYTES = 16;

/** A value the guest may see whole: a random control or canary, or a public marker. */
export function needleFor(label: string, value: string): Needle {
  return { label, base64: Buffer.from(value, "utf8").toString("base64") };
}

/**
 * Only the secret's first 16 bytes (half, if shorter) go in, which every full copy contains.
 * The start, because tokens begin with public prefixes, so the least of the random part goes in.
 */
export function secretFor(label: string, value: string): Secret {
  const bytes = Buffer.from(value, "utf8");
  const piece = bytes.subarray(0, Math.min(SECRET_PIECE_BYTES, Math.ceil(bytes.length / 2)));
  return {
    needle: { label, base64: piece.toString("base64"), length: bytes.length },
    sha256: sha256(bytes),
  };
}

export const sha256 = (bytes: Uint8Array | string) =>
  NodeCrypto.createHash("sha256").update(bytes).digest("hex");

/** How often `text` occurs, and for `length`, how often each hash of that many bytes from it. */
export function findText(data: Buffer, text: Buffer, length?: number) {
  let count = 0;
  const hashes: Record<string, number> = {};
  for (let at = data.indexOf(text); at !== -1; at = data.indexOf(text, at + 1)) {
    count++;
    if (length === undefined) continue;
    const hash = at + length <= data.length ? sha256(data.subarray(at, at + length)) : "cut off";
    hashes[hash] = (hashes[hash] ?? 0) + 1;
  }
  return { count, hashes };
}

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
}

/** Files under `roots` plus every readable process environment and command line. */
function search(input: SearchInput) {
  const hits: Record<
    string,
    { count: number; places: Array<string>; hashes: Record<string, number> }
  > = {};
  const record = (label: string, found: ReturnType<typeof findText>, place: string) => {
    const hit = (hits[label] ??= { count: 0, places: [], hashes: {} });
    hit.count += found.count;
    if (found.count > 0 && hit.places.length < 8) hit.places.push(place);
    for (const [hash, count] of Object.entries(found.hashes)) {
      hit.hashes[hash] = (hit.hashes[hash] ?? 0) + count;
    }
  };
  for (const { label } of input.needles) record(label, { count: 0, hashes: {} }, "");
  const texts = input.needles.map(({ label, base64, length }) => ({
    label,
    text: Buffer.from(base64, "base64"),
    length,
  }));
  const scan = (data: Buffer, place: string) => {
    for (const { label, text, length } of texts) {
      record(label, findText(data, text, length), place);
    }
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

const vsockConnect = (port: number) =>
  new Promise<string>((resolve) => {
    NodeChildProcess.execFile(
      "socat",
      ["-T", "3", "-u", "OPEN:/dev/null", `VSOCK-CONNECT:2:${port}`],
      { encoding: "utf8", timeout: 10_000 },
      (error, _stdout, stderr) =>
        // socat's last line ends in the connect error, after its timestamp and socket details.
        resolve(
          error === null
            ? "connected"
            : (stderr.trim().split("\n").at(-1) ?? "").replace(/^.*\): /, ""),
        ),
    );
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
    vsock: await Promise.all(
      input.vsock.map(async (port) => ({ port, outcome: await vsockConnect(port) })),
    ),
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
  readonly calls: ReadonlyArray<string | { readonly name: string; readonly arguments: object }>;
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
  for (const [index, entry] of input.calls.entries()) {
    const { name, ...params } = typeof entry === "string" ? { name: entry, arguments: {} } : entry;
    const call = await send({ id: 3 + index, method: "tools/call", params: { name, ...params } });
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
