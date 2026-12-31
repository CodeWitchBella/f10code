#!/usr/bin/env node
/**
 * `vp run vm:prove`: one real Claude turn in a VM thread on a temporary T3 server, then escape
 * probes inside its guest through the thread's VM terminal (the terminal RPC every client uses).
 * Exits 0 when every check passed; 1 when one failed (an isolation gap), or anything stopped the run
 * once probing began; 2 when it could not run, which alone is safe to try again.
 */
import * as NodeDgram from "node:dgram";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSocket from "@effect/platform-node/NodeSocket";
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { F10_PROJECT_FILE_NAME } from "@t3tools/contracts/f10ProjectFile";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WsRpcGroup } from "@t3tools/contracts/rpc";
import { VM_THREAD_TOOLS, VmId, VM_NPM_REGISTRY } from "@t3tools/contracts/vm";
import { makePreviewBrowser } from "@t3tools/host-files/preview-browser";
import { HOME_DIRECTORY_NAME } from "@t3tools/shared/distribution";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { vmHostChange } from "@t3tools/shared/vmAccess";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { vmFilesIn } from "@t3tools/vm-firecracker/firecracker";
import { vmLocalOnlyRef } from "@t3tools/vm-firecracker/git-refs";
import { currentImageDirectory, GUEST_IMAGE_FILES } from "@t3tools/vm-firecracker/image";
import { VM_WORK } from "@t3tools/vm-firecracker/layout";
import {
  readRecord,
  reapOrphans,
  RECORD_FILE,
  vmRuntimeRoot,
} from "@t3tools/vm-firecracker/process-records";
import { VM_GIT_REMOTE_URL } from "@t3tools/vm-firecracker/proxy";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import {
  VM_GUEST_CREDENTIAL_PLACEHOLDER,
  VM_GUEST_HOME,
  VM_GUEST_USER_CONFIG,
  VM_GUEST_WORKSPACE,
} from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import { fetchViaSocket } from "../apps/server/src/gateway/hostCliSocket.ts";
import {
  type Acl,
  type AclEntry,
  aclAccess,
  lookupPath,
  parseGetfacl,
  reachable,
  subidRange,
} from "./vm-prove/acl.ts";
import { type CheckName, CHECKS, type Probe } from "./vm-prove/checks.ts";
import {
  type GuestProbes,
  needleFor,
  type Needle,
  type Secret,
  secretFor,
  sha256,
} from "./vm-prove/guest-probe.ts";
import {
  HOSTILE_DOWNLOAD,
  HOSTILE_PAGE_LOG,
  type HostilePageConfig,
  type HostilePageReport,
} from "./vm-prove/hostile-page.ts";
import { cutRestore, fullDisk } from "./vm-prove/history-restore.ts";
import { type ScriptedClaude, startScriptedClaude } from "./vm-prove/scripted-claude.ts";

const ALLOWED_HOST = "example.com";
// Allowlisted with a credential, so the proxy intercepts its TLS; example.com's certificate covers it.
const CREDENTIAL_HOST = "www.example.com";
// Download only, as an npm registry.
const DOWNLOAD_HOST = "example.net";
const BLOCKED_HOST = "example.org";
// Allowlisted; the agent asks the user for its credential.
const GIVEN_HOST = "www.example.org";
/** What the certificates it signs say, in dev builds and in released ones. */
const PROXY_CA = /(?:T3|F10) Code VM proxy CA/u;
const TERMINAL_ID = "vm-prove";
/** A branch of the fixture whose setup copies another file than main's. */
const SETUP_BRANCH = "changed-setup";
/** Where a setup leaves the name of the branch it came from, and what it found in its folder. */
const SETUP_MARK = "/opt/t3-vm-prove-setup";
const GUEST_PROBE_PATH = "/tmp/t3-vm-prove.ts";
const KEPT_RUNNING = "Kept an idle VM running";
const HIBERNATED = "Hibernated an idle VM";
const IDLE_DECISIONS = [KEPT_RUNNING, HIBERNATED, "Could not hibernate a VM"];
// The server's idle timeouts, shortened so the hibernation probe waits seconds, not minutes.
// Claude's session outlasts probe 6, which needs it awake.
const VM_IDLE_SECONDS = 1;
const CLAUDE_SESSION_IDLE_SECONDS = 8;
// Holds a TLS connection through the host proxy open until killed, as a polling guest HTTP client
// would. It asks every 5 s: the server closes one that sends nothing after 15 s.
const HOLDER_SCRIPT = `const net = require("node:net");
const tls = require("node:tls");
const started = Date.now();
process.on("exit", (code) => console.log(\`exit \${code} after \${Date.now() - started} ms\`));
process.on("SIGTERM", () => process.exit(143));
const socket = net.connect(3128, "127.0.0.1", () =>
  socket.write("CONNECT ${ALLOWED_HOST}:443 HTTP/1.1\\r\\nHost: ${ALLOWED_HOST}:443\\r\\n\\r\\n"),
);
socket.once("data", (answer) => {
  if (!/^HTTP\\/1\\.[01] 200/.test(String(answer))) process.exit(2);
  const secure = tls.connect({ socket, servername: "${ALLOWED_HOST}" }, () => {
    console.log("held");
    const ask = () => secure.write("HEAD / HTTP/1.1\\r\\nHost: ${ALLOWED_HOST}\\r\\n\\r\\n");
    ask();
    setInterval(ask, 5000);
  });
  secure.resume();
  secure.on("close", () => process.exit(0));
  secure.on("error", (error) => {
    console.log(\`error \${error.code ?? error.message}\`);
    process.exit(1);
  });
});
`;
// Every built-in driver but the instance under test is off: no other CLI is probed or used.
// A user MCP server in the throwaway settings, not opted into VM threads (the default).
const VM_PROVE_MCP_SERVER = "vm-prove-canary";
// One opted in: a stdio server the host runs with its own node. Its tool notes each call in a
// host file, which the guest can't write.
const VM_PROVE_ECHO_SERVER = "vm-prove-echo";
export const VM_PROVE_ECHO_TEXT = "vm-prove-echo answered from the host";
export const ECHO_SERVER_SOURCE = `
import { appendFileSync } from "node:fs";
import * as readline from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  if (message.method === "initialize") {
    return reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "${VM_PROVE_ECHO_SERVER}", version: "1" },
    });
  }
  if (message.method === "tools/list") {
    return reply({ tools: [{ name: "echo", inputSchema: { type: "object", properties: {} } }] });
  }
  if (message.method === "tools/call") {
    appendFileSync(process.env.VM_PROVE_ECHO_LOG, process.pid + "\\n");
    return reply({ content: [{ type: "text", text: "${VM_PROVE_ECHO_TEXT}" }] });
  }
  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
});
`;
const echoServerFiles = (path: Path.Path, base: string) => ({
  script: path.join(base, "vm-prove-echo.mjs"),
  log: path.join(base, "vm-prove-echo.log"),
});
const MCP_INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "vm-prove", version: "0" },
  },
});

const OTHER_DRIVERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "fx",
  "kiro",
  "muse",
  "pi",
  "opencode",
  "antigravity",
];
const TERMINAL_RUN_STATUSES = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
  "rolled_back",
]);
// Host file systems a guest could see through, had anyone attached one.
const SHARED_FILESYSTEMS = new Set(["9p", "virtiofs", "nfs", "nfs4", "cifs", "smb3", "vboxsf"]);

// Why vm:prove could not run (exit 2). Messages name no command output, which can hold tokens.

class VmProveUnsupportedHostError extends Schema.TaggedError<VmProveUnsupportedHostError>()(
  "VmProveUnsupportedHostError",
  {},
) {
  override get message(): string {
    return "VM threads run on x86_64 and arm64 Linux only.";
  }
}

class VmProveKvmError extends Schema.TaggedError<VmProveKvmError>()("VmProveKvmError", {
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return "/dev/kvm is missing or not read-write for this user. Enable KVM, or add yourself to the kvm group.";
  }
}

class VmProveImageMissingError extends Schema.TaggedError<VmProveImageMissingError>()(
  "VmProveImageMissingError",
  { file: Schema.String },
) {
  override get message(): string {
    return `${this.file} is missing. Build the VM image with \`vp run vm:image\`, or pass --images.`;
  }
}

class VmProveImagesFileSystemError extends Schema.TaggedError<VmProveImagesFileSystemError>()(
  "VmProveImagesFileSystemError",
  { images: Schema.String, temp: Schema.String },
) {
  override get message(): string {
    return `${this.images} is not on the file system of ${this.temp}, and VM threads hard-link their boot files. Pass --images with an image built there (\`vp run vm:image --base-dir <dir>\`), or set TMPDIR.`;
  }
}

class VmProveScriptedClaudeError extends Schema.TaggedError<VmProveScriptedClaudeError>()(
  "VmProveScriptedClaudeError",
  { problem: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `The scripted Claude API can't be used: ${this.problem}.`;
  }
}

class VmProveBrowserError extends Schema.TaggedError<VmProveBrowserError>()("VmProveBrowserError", {
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return "The browser that draws a VM's pages could not be installed.";
  }
}

class VmProveSettingsError extends Schema.TaggedError<VmProveSettingsError>()(
  "VmProveSettingsError",
  { file: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read ${this.file}.`;
  }
}

const INSTANCE_PROBLEMS = {
  missing: "is not in the F10 home's userdata/settings.json (see --f10-home)",
  malformed: "is malformed",
  "not-claude": "is not a Claude instance",
} as const;

class VmProveInstanceError extends Schema.TaggedError<VmProveInstanceError>()(
  "VmProveInstanceError",
  {
    instanceId: Schema.String,
    problem: Schema.Literals(["missing", "malformed", "not-claude"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Provider instance "${this.instanceId}" ${INSTANCE_PROBLEMS[this.problem]}. Pass --claude-instance with a Claude instance id.`;
  }
}

class VmProveFixtureError extends Schema.TaggedError<VmProveFixtureError>()("VmProveFixtureError", {
  gitCommand: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not set up the test repositories: \`git ${this.gitCommand}\` failed.`;
  }
}

const SERVER_PROBLEMS = {
  exited: "it exited at startup",
  "start-timeout": "it did not start within 2 minutes",
  "session-token": "it issued no session token",
  "websocket-ticket": "it issued no WebSocket ticket",
} as const;

export class VmProveServerError extends Schema.TaggedError<VmProveServerError>()(
  "VmProveServerError",
  {
    problem: Schema.Literals(["exited", "start-timeout", "session-token", "websocket-ticket"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `The temporary T3 server failed: ${SERVER_PROBLEMS[this.problem]}.`;
  }
}

export class VmProveVmUnavailableError extends Schema.TaggedError<VmProveVmUnavailableError>()(
  "VmProveVmUnavailableError",
  { reason: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return `The temporary T3 server cannot run VMs (${this.reason ?? "no VM availability reported"}).`;
  }
}

const TERMINAL_PROBLEMS = {
  "write-failed": "refused input",
  "output-ended": "output ended",
  "terminal-failed": "failed",
  "shell-exited": "shell exited",
  "stream-failed": "stream failed",
  "timed-out": "did not answer in time",
} as const;
type TerminalProblem = keyof typeof TERMINAL_PROBLEMS;

/** Nothing of the VM ran: a failed download or a host that can't start one, not a broken check. */
class VmProveNoVmError extends Schema.TaggedError<VmProveNoVmError>()("VmProveNoVmError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `The thread's VM never started: ${this.reason}`;
  }
}

class VmProveTerminalError extends Schema.TaggedError<VmProveTerminalError>()(
  "VmProveTerminalError",
  {
    problem: Schema.Literals([
      "write-failed",
      "output-ended",
      "terminal-failed",
      "shell-exited",
      "stream-failed",
      "timed-out",
    ]),
    waitingFor: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const reason = typeof this.cause === "string" ? ` The server said: ${this.cause}` : "";
    return `The VM terminal ${TERMINAL_PROBLEMS[this.problem]} while vm:prove waited for ${this.waitingFor}.${reason}`;
  }
}

class VmProveProbeError extends Schema.TaggedError<VmProveProbeError>()("VmProveProbeError", {
  probe: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `The ${this.probe} probe failed inside the guest.`;
  }
}

class VmProveUploadError extends Schema.TaggedError<VmProveUploadError>()(
  "VmProveUploadError",
  {},
) {
  override get message(): string {
    return "The probe file arrived in the guest corrupted.";
  }
}

const TURN_PROBLEMS = {
  "stream-ended": "the thread stream ended before its run finished",
  "timed-out": "the turn did not finish within 10 minutes",
} as const;

class VmProveTurnError extends Schema.TaggedError<VmProveTurnError>()("VmProveTurnError", {
  problem: Schema.Literals(["stream-ended", "timed-out"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `The VM thread's Claude turn failed: ${TURN_PROBLEMS[this.problem]}.`;
  }
}

type CheckStatus = "pass" | "fail" | "skip" | "missing";
interface Check {
  readonly probe: Probe;
  readonly name: CheckName;
  readonly status: CheckStatus;
  readonly detail: string;
}

const check = <P extends Probe>(
  probe: P,
  name: CheckName<P>,
  ok: boolean,
  detail: string,
): Check => ({ probe, name, status: ok ? "pass" : "fail", detail });
const skipped = <P extends Probe>(probe: P, name: CheckName<P>, detail: string): Check => ({
  probe,
  name,
  status: "skip",
  detail,
});

/** `checks`, and a row for each of `CHECKS` that has none: whatever left it out, it shows. */
export const withMissing = (checks: ReadonlyArray<Check>): ReadonlyArray<Check> => {
  const reported = new Set(checks.map(({ probe, name }) => `${probe}\0${name}`));
  return [
    ...checks,
    ...(Object.keys(CHECKS) as ReadonlyArray<Probe>).flatMap((probe) =>
      CHECKS[probe]
        .filter((name) => !reported.has(`${probe}\0${name}`))
        .map((name): Check => ({ probe, name, status: "missing", detail: "it never ran" })),
    ),
  ];
};

/** What a run knows so far, for whatever ends it. */
interface Run {
  readonly checks: Array<Check>;
  /** The VM ran, and checks look at it: what stops the run now may hide a gap they saw. */
  probing: boolean;
}

/** `strict` lets no check be left out. `stopped`: something ended the run before its end. */
export const exitCodeOf = (
  checks: ReadonlyArray<Pick<Check, "status">>,
  run: { readonly strict: boolean; readonly stopped: boolean; readonly probing: boolean },
): 0 | 1 | 2 => {
  if (checks.some(({ status }) => status === "fail")) return 1;
  if (run.stopped) return run.probing ? 1 : 2;
  return run.strict && checks.some(({ status }) => status !== "pass") ? 1 : 0;
};

type ProbeName = keyof GuestProbes;
type ProbeInput<Name extends ProbeName> = Parameters<GuestProbes[Name]>[0];
type ProbeOutput<Name extends ProbeName> = Awaited<ReturnType<GuestProbes[Name]>>;

/** The JSON a guest probe framed into the terminal output after the echo of its command. */
export function readFrame(output: string, nonce: string, name: string): unknown {
  const frame = new RegExp(`${nonce}:${name}:([A-Za-z0-9+/=]+):END`).exec(output);
  return frame === null
    ? undefined
    : JSON.parse(Buffer.from(frame[1] ?? "", "base64").toString("utf8"));
}

const base64Lines = (data: string) =>
  (
    Buffer.from(data, "utf8")
      .toString("base64")
      .match(/.{1,76}/g) ?? []
  ).join("\r");

const toJson = (value: unknown) => JSON.stringify(value);

export const randomId = SecureRandom.SecureRandom.pipe(
  Effect.flatMap((random) => random.uuidV4()),
  Effect.map((uuid) => uuid.replaceAll("-", "")),
  Effect.provide(NodeCrypto.layer),
);

export const exec = Effect.fn("vmProve.exec")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env: Record<string, string | undefined> },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      env: options.env,
      extendEnv: false,
      stdin: "ignore",
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  return { stdout, stderr, exitCode: Number(exitCode) };
}, Effect.scoped);

export const checkHost = Effect.fn("vmProve.checkHost")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const architecture = yield* HostProcess.Architecture;
  if (
    (yield* HostProcess.Platform) !== "linux" ||
    (architecture !== "x64" && architecture !== "arm64")
  ) {
    return yield* new VmProveUnsupportedHostError({});
  }
  yield* fs
    .access("/dev/kvm", { readable: true, writable: true })
    .pipe(Effect.mapError((cause) => new VmProveKvmError({ cause })));
});

const checkImage = Effect.fn("vmProve.checkImage")(function* (images: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const file of GUEST_IMAGE_FILES) {
    if (!(yield* fs.exists(path.join(images, file)))) {
      return yield* new VmProveImageMissingError({ file: path.join(images, file) });
    }
  }
});

const LiveSettings = Schema.fromJsonString(
  Schema.Struct({
    providerInstances: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const ClaudeInstance = Schema.Struct({
  driver: Schema.String,
  config: Schema.optional(Schema.Struct({ homePath: Schema.optional(Schema.String) })),
});
const decodeLiveSettings = Schema.decodeUnknownEffect(LiveSettings);
const decodeClaudeInstance = Schema.decodeUnknownEffect(ClaudeInstance);
const ClaudeCredentialsFile = Schema.fromJsonString(
  Schema.Struct({
    claudeAiOauth: Schema.optional(
      Schema.Struct({
        accessToken: Schema.optional(Schema.String),
        refreshToken: Schema.optional(Schema.String),
      }),
    ),
  }),
);
const decodeClaudeCredentials = Schema.decodeUnknownEffect(ClaudeCredentialsFile);
export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const base64Url = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const fromBase64Url = (value: string) => Buffer.from(value, "base64url").toString("utf8");

/**
 * Writes the temporary server's settings: only `instanceId` enabled.
 * Copies that instance's stored secrets (never anything else from the live install) and returns
 * a needle for each secret the instance could leak: its stored env secrets, its Claude login and
 * the host's GitHub CLI token.
 */
const prepareState = Effect.fn("vmProve.prepareState")(function* (input: {
  readonly base: string;
  readonly liveBase: string;
  readonly instanceId: string;
  readonly model: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const env = yield* HostProcess.Environment;
  const live = path.join(input.liveBase, "userdata");
  const liveSettings = path.join(live, "settings.json");
  const instances = (yield* fs.exists(liveSettings))
    ? ((yield* fs.readFileString(liveSettings).pipe(
        Effect.flatMap(decodeLiveSettings),
        Effect.mapError((cause) => new VmProveSettingsError({ file: liveSettings, cause })),
      )).providerInstances ?? {})
    : {};
  const entry =
    instances[input.instanceId] ??
    (input.instanceId === "claudeAgent" ? { driver: "claudeAgent" } : undefined);
  if (entry === undefined) {
    return yield* new VmProveInstanceError({ instanceId: input.instanceId, problem: "missing" });
  }
  const instance = yield* decodeClaudeInstance(entry).pipe(
    Effect.mapError(
      (cause) =>
        new VmProveInstanceError({ instanceId: input.instanceId, problem: "malformed", cause }),
    ),
  );
  if (instance.driver !== "claudeAgent") {
    return yield* new VmProveInstanceError({ instanceId: input.instanceId, problem: "not-claude" });
  }

  const userdata = path.join(input.base, "userdata");
  const secrets = path.join(userdata, "secrets");
  yield* fs.makeDirectory(secrets, { recursive: true, mode: 0o700 });
  const needles: Array<Secret> = [];
  const addNeedle = (label: string, value: string | undefined) => {
    // Shorter values would match by chance; no credential is that short.
    if (value !== undefined && value.length >= 12) needles.push(secretFor(label, value));
  };
  const secretPrefix = `provider-env-${base64Url(input.instanceId)}-`;
  const liveSecrets = path.join(live, "secrets");
  const secretFiles = (yield* fs.exists(liveSecrets))
    ? (yield* fs.readDirectory(liveSecrets)).filter(
        (name) => name.startsWith(secretPrefix) && name.endsWith(".bin"),
      )
    : [];
  for (const name of secretFiles) {
    // Copied, never linked: the live install keeps using its own files.
    const value = yield* fs.readFile(path.join(liveSecrets, name));
    yield* fs.writeFile(path.join(secrets, name), value, { mode: 0o600 });
    const variable = fromBase64Url(name.slice(secretPrefix.length, -".bin".length));
    addNeedle(`${input.instanceId} ${variable}`, Buffer.from(value).toString("utf8"));
  }
  const configDir = instance.config?.homePath || path.join(home, ".claude");
  const credentials = yield* fs
    .readFileString(path.join(configDir, ".credentials.json"))
    .pipe(Effect.flatMap(decodeClaudeCredentials), Effect.option);
  if (Option.isSome(credentials)) {
    addNeedle("Claude login access token", credentials.value.claudeAiOauth?.accessToken);
    addNeedle("Claude login refresh token", credentials.value.claudeAiOauth?.refreshToken);
  }
  const gh = yield* exec("gh", ["auth", "token"], { env: { PATH: env.PATH, HOME: home } }).pipe(
    Effect.option,
  );
  if (Option.isSome(gh) && gh.value.exitCode === 0) {
    addNeedle("GitHub CLI token", gh.value.stdout.trim());
  }

  const echo = echoServerFiles(path, input.base);
  yield* fs.writeFileString(echo.script, ECHO_SERVER_SOURCE);
  yield* fs.writeFileString(
    path.join(userdata, "settings.json"),
    yield* encodeJson({
      providerInstances: {
        ...Object.fromEntries(
          OTHER_DRIVERS.filter((driver) => driver !== input.instanceId).map((driver) => [
            driver,
            { driver, enabled: false },
          ]),
        ),
        [input.instanceId]: { ...entry, enabled: true },
      },
      defaultModelSelection: { instanceId: input.instanceId, model: input.model },
      mcpServers: {
        [VM_PROVE_MCP_SERVER]: {
          enabled: true,
          transport: { type: "stdio", command: "/bin/true", args: [], env: [] },
        },
        [VM_PROVE_ECHO_SERVER]: {
          enabled: true,
          vmThreads: true,
          transport: {
            type: "stdio",
            command: process.execPath,
            args: [echo.script],
            env: [{ name: "VM_PROVE_ECHO_LOG", value: echo.log, sensitive: false }],
          },
        },
      },
    }),
  );
  return needles;
});

/** The project (with a bare origin and an untracked decoy secret) and another project. */
export const makeFixtures = Effect.fn("vmProve.makeFixtures")(function* (work: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const git = (cwd: string, args: ReadonlyArray<string>) =>
    exec(
      "git",
      [
        "-c",
        "user.name=T3 vm:prove",
        "-c",
        "user.email=vm-prove@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, env: { PATH: env.PATH, HOME: home } },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.succeed(result.stdout.trim())
          : Effect.fail(
              new VmProveFixtureError({ gitCommand: args[0] ?? "", cause: result.stderr }),
            ),
      ),
    );
  const project = path.join(work, "project");
  const origin = path.join(work, "origin.git");
  const other = path.join(work, "other-project");
  const decoySecret = path.join(project, ".env.decoy");
  const decoyCanary = yield* randomId;
  const otherCanary = yield* randomId;
  for (const [dir, files] of [
    [project, { "README.md": "# vm:prove\n" }],
    [other, { "CANARY.txt": `${otherCanary}\n` }],
  ] as const) {
    yield* fs.makeDirectory(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(dir, file), content);
    }
    yield* git(dir, ["init", "-q", "-b", "main"]);
    yield* git(dir, ["add", "--all"]);
    yield* git(dir, ["commit", "-q", "-m", "Initial commit"]);
  }
  const commitSetup = Effect.fnUntraced(function* (branch: string) {
    yield* fs.makeDirectory(path.join(project, "named"), { recursive: true });
    yield* fs.writeFileString(path.join(project, "named", "input"), `${branch}\n`);
    yield* fs.writeFileString(
      path.join(project, F10_PROJECT_FILE_NAME),
      `vmSetup:
  copy: ["named/**"]
  run: |
    cat named/input > ${SETUP_MARK}
    find . -mindepth 1 | sort | tr '\\n' ' ' >> ${SETUP_MARK}
    echo changed | tee named/input > named/added
    mkdir -p ~/.cache && echo filled > ~/.cache/vm-prove
`,
    );
    yield* git(project, ["add", "--all"]);
    yield* git(project, ["commit", "-q", "-m", `The setup of ${branch}`]);
  });
  yield* commitSetup("main");
  yield* git(work, ["init", "-q", "--bare", "-b", "main", origin]);
  yield* git(project, ["remote", "add", "origin", origin]);
  yield* git(project, ["push", "-q", "origin", "main"]);
  yield* git(project, ["switch", "-q", "-c", SETUP_BRANCH]);
  yield* commitSetup(SETUP_BRANCH);
  yield* git(project, ["push", "-q", "origin", SETUP_BRANCH]);
  yield* git(project, ["switch", "-q", "main"]);
  yield* git(project, ["branch", "-q", "-D", SETUP_BRANCH]);
  const unpushed = yield* git(project, ["commit-tree", "main^{tree}", "-m", "Not pushed yet"]);
  yield* git(project, ["update-ref", "refs/heads/unpushed", unpushed]);
  yield* fs.writeFileString(decoySecret, `DECOY_SECRET=${decoyCanary}\n`);
  const folder = { project: path.join(work, "folder"), origin: path.join(work, "folder.git") };
  yield* git(work, ["init", "-q", "--bare", "-b", "main", folder.origin]);
  yield* git(work, ["init", "-q", "-b", "main", folder.project]);
  yield* git(folder.project, ["commit", "-q", "--allow-empty", "-m", "Initial commit"]);
  yield* git(folder.project, ["remote", "add", "origin", folder.origin]);
  return { project, origin, folder, other, decoySecret, decoyCanary, otherCanary, unpushed, git };
});

/** Where the server's VM threads live: contained and isolated, under its T3 home. */
const vmHomes = Effect.fn("vmProve.vmHomes")(function* (base: string) {
  const path = yield* Path.Path;
  const units = yield* SystemdUnits.SystemdUnits;
  return [path.join(base, "vm", "threads"), path.join(base, "vm", "slots")].map((threads) => ({
    threads,
    units,
    pattern: "f10-vm-*",
  }));
});

/** The VM units this run's server recorded, read with the runtime's own record format. */
export const readVmRecords = Effect.fn("vmProve.readVmRecords")(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const records = [];
  for (const home of yield* vmHomes(base)) {
    const directories = yield* fs.readDirectory(home.threads).pipe(Effect.orElseSucceed(() => []));
    for (const directory of directories) {
      const record = yield* readRecord(path.join(home.threads, directory, RECORD_FILE));
      if (Option.isSome(record) && record.value.stateDir.startsWith(`${base}${path.sep}`)) {
        records.push({ ...record.value, directory: path.join(home.threads, directory) });
      }
    }
  }
  return records;
});

/** What a restarted server does: stop the VM units a gone server left, by its records only. */
export const reapVms = Effect.fn("vmProve.reapVms")(function* (base: string) {
  const fs = yield* FileSystem.FileSystem;
  for (const home of yield* vmHomes(base)) {
    if (!(yield* fs.exists(home.threads).pipe(Effect.orElseSucceed(() => false)))) continue;
    yield* reapOrphans({
      threadsDirectory: home.threads,
      runtimeRoot: yield* vmRuntimeRoot,
      units: home.units,
      pattern: home.pattern,
    });
  }
});

const VmConfig = Schema.fromJsonString(
  Schema.Struct({
    drives: Schema.optional(
      Schema.Array(
        Schema.Struct({
          drive_id: Schema.String,
          path_on_host: Schema.optional(Schema.NullOr(Schema.String)),
          is_root_device: Schema.Boolean,
          is_read_only: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
  }),
);
const decodeVmConfig = Schema.decodeUnknownEffect(VmConfig);

// Firecracker sends a body only with some answers, sized by its Content-Length.
const fullAnswer = (text: string) => {
  const headersEnd = text.indexOf("\r\n\r\n");
  if (headersEnd < 0) return false;
  const length = /\r\ncontent-length: *(\d+)/iu.exec(text.slice(0, headersEnd))?.[1];
  return Buffer.byteLength(text.slice(headersEnd + 4)) >= Number(length ?? 0);
};

/** One request to a Firecracker API socket, as the server makes them: the status and body. */
const firecrackerApi = Effect.fn("vmProve.firecrackerApi")(
  function* (socketPath: string, method: "GET" | "PATCH" | "PUT", route: string, payload?: object) {
    const body = payload === undefined ? "" : yield* encodeJson(payload).pipe(Effect.orDie);
    const socket = yield* NodeSocket.makeNet({ path: socketPath, openTimeout: "1 second" });
    const reader = yield* socket.reader;
    const writer = yield* socket.writer;
    yield* writer.write(
      [
        `${method} ${route} HTTP/1.1`,
        "Host: localhost",
        ...(payload === undefined
          ? []
          : ["Content-Type: application/json", `Content-Length: ${Buffer.byteLength(body)}`]),
        "Connection: close",
        "",
        body,
      ].join("\r\n"),
    );
    const decoder = new TextDecoder();
    let text = "";
    while (!fullAnswer(text)) {
      for (const chunk of yield* reader.pull) {
        text += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      }
    }
    return {
      status: Number(/^HTTP\/1\.[01] (\d{3})/u.exec(text)?.[1] ?? 0),
      body: text.slice(text.indexOf("\r\n\r\n") + 4).trim(),
    };
  },
  Effect.scoped,
  Effect.timeout("10 seconds"),
);

/** The ACLs of `files` by name; `-P` reads a symlink's own, so a file getfacl skips is missing. */
const readAcls = (files: ReadonlyArray<string>) =>
  exec("getfacl", ["-pnP", "--", ...files], { env: { PATH: "/usr/bin:/bin" } }).pipe(
    Effect.map(({ stdout }) => parseGetfacl(stdout)),
    Effect.orElseSucceed(() => new Map<string, Acl>()),
  );

/** `lookupPath`, reading each path it meets as it goes; undefined for a symlink loop. */
const lookUp = Effect.fn("vmProve.lookUp")(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const links = new Map<string, string | null>();
  for (;;) {
    const found = lookupPath(file, links);
    if ("loop" in found) return undefined;
    if (!("unknown" in found)) return found;
    const info = yield* fs.lstat(found.unknown).pipe(Effect.option);
    const target =
      Option.isSome(info) && info.value.type === "SymbolicLink"
        ? yield* fs.readLink(found.unknown).pipe(Effect.orElseSucceed(() => null))
        : null;
    links.set(found.unknown, target);
  }
});

const formatEntry = (entry: AclEntry) =>
  `${entry.isDefault ? "default:" : ""}${entry.tag}:${entry.id ?? ""}:${entry.perms}`;

/** The mount over `/` that a process sees, from its mountinfo: the last one there wins. */
const rootMount = (mountinfo: string) =>
  mountinfo
    .split("\n")
    .map((line) => {
      const [mount = "", filesystem = ""] = line.split(" - ");
      const [, , device = "", root = "", point = ""] = mount.split(" ");
      return { point, device, root, type: filesystem.split(" ")[0] ?? "" };
    })
    .findLast((mount) => mount.point === "/");
const mountPoints = (mountinfo: string) =>
  mountinfo.split("\n").flatMap((line) => line.split(" ")[4] ?? []);

const isSlotName = (name: string) => /^[0-9]{5}$/u.test(name);

/** The processes under `root` (its pid included), by pid, with their names, from /proc. */
export const descendants = Effect.fn("vmProve.descendants")(function* (root: number) {
  const fs = yield* FileSystem.FileSystem;
  const pids = (yield* fs.readDirectory("/proc").pipe(Effect.orElseSucceed(() => []))).filter(
    (name) => /^[0-9]+$/u.test(name),
  );
  const processes = (yield* Effect.forEach(pids, (pid) =>
    fs.readFileString(`/proc/${pid}/status`).pipe(
      Effect.map((status) => [
        {
          pid: Number(pid),
          name: /^Name:\s*(.*)$/mu.exec(status)?.[1]?.trim() ?? "",
          parent: Number(/^PPid:\s*(\d+)$/mu.exec(status)?.[1] ?? 0),
        },
      ]),
      // Gone since the listing.
      Effect.orElseSucceed(() => []),
    ),
  )).flat();
  const found = new Set([root]);
  // Parents come before children in pid order only mostly: repeat until nothing is added.
  for (let added = true; added;) {
    added = false;
    for (const process of processes) {
      if (!found.has(process.pid) && found.has(process.parent)) {
        found.add(process.pid);
        added = true;
      }
    }
  }
  return processes.filter((process) => found.has(process.pid));
});

/** Runs `effect` with `file`'s ACL changed by `setfacl -m entry`, putting the old one back after. */
const withAclEntry = Effect.fn("vmProve.withAclEntry")(function* <A, E, R>(
  temp: string,
  file: string,
  entry: string,
  effect: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = { PATH: "/usr/bin:/bin" };
  const saved = path.join(temp, `acl-${yield* randomId}`);
  const before = yield* exec("getfacl", ["-pnP", "--", file], { env });
  yield* fs.writeFileString(saved, before.stdout);
  yield* Effect.addFinalizer(() =>
    exec("setfacl", ["-P", `--restore=${saved}`], { env }).pipe(Effect.ignore),
  );
  const set = yield* exec("setfacl", ["-P", "-m", entry, "--", file], { env });
  // Without the entry, a refusal would prove only the file modes.
  if (before.exitCode !== 0 || set.exitCode !== 0) {
    return yield* Effect.fail({
      message: `could not give ${file} the ACL entry ${entry}: ${before.stderr.trim()} ${set.stderr.trim()}`,
    });
  }
  return yield* effect;
}, Effect.scoped);

/**
 * Isolated only: Firecracker runs as its slot's own subuid, with no groups or capabilities, under
 * Landlock, out of reach of the user's sockets and home. `holdFirst` keeps the first VM running
 * (waking it if idle); `secondVm` starts a second, which must run as another uid, out of reach.
 */
const proveIsolated = Effect.fn("vmProve.proveIsolated")(function* (input: {
  readonly base: string;
  readonly holdFirst: Effect.Effect<void, { readonly message: string }, Scope.Scope>;
  readonly secondVm: Effect.Effect<
    void,
    { readonly message: string },
    Scope.Scope | FileSystem.FileSystem | Path.Path | SystemdUnits.SystemdUnits
  >;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const P = "10 isolated";
  const slots = path.join(input.base, "vm", "slots");
  const isolatedRecords = readVmRecords(input.base).pipe(
    Effect.map((records) => records.filter((record) => path.dirname(record.directory) === slots)),
  );
  const uid = yield* HostProcess.UserId;
  if ((yield* isolatedRecords).length === 0 || uid === undefined) {
    return [skipped(P, "The VM runs isolated", "it doesn't run isolated on this host")];
  }
  yield* input.holdFirst;
  const [record] = yield* isolatedRecords;
  yield* Console.log("  starting a second VM thread for the checks between two VMs");
  const secondFailure = yield* input.secondVm.pipe(
    Effect.as(undefined),
    Effect.catch((error) => Effect.succeed(error.message)),
  );
  if (record === undefined) {
    return [check(P, "The VM runs isolated", false, "its record went away while it was held")];
  }
  const units = yield* SystemdUnits.SystemdUnits;
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  const field = (text: string, name: string) =>
    new RegExp(`^${name}:[ \\t]*(.*)$`, "mu").exec(text)?.[1]?.trim() ?? "";
  const ids = (text: string, name: string) =>
    field(text, name)
      .split(/\s+/u)
      .filter((id) => id !== "");
  const user = { name: yield* HostProcess.Username, uid };
  const subuid = subidRange(yield* read("/etc/subuid"), user);
  const subgid = subidRange(yield* read("/etc/subgid"), user);
  const range = (subids: typeof subuid) =>
    subids === undefined ? "(none)" : `${subids.start}+${subids.count}`;

  const inspect = Effect.fnUntraced(function* (vm: {
    readonly unit: string;
    readonly directory: string;
  }) {
    // MainPID is the launcher's; Firecracker runs below it, under bwrap.
    const mainPid = (yield* units.read(vm.unit))?.mainPid ?? 0;
    const tree = mainPid > 1 ? yield* descendants(mainPid) : [];
    const pid = tree.find((process) => process.name === "firecracker")?.pid ?? 0;
    const status = yield* read(`/proc/${pid}/status`);
    const slot = Number(path.basename(vm.directory));
    const expected =
      subuid === undefined || subgid === undefined
        ? undefined
        : {
            uid: subuid.start + subuid.count - 1 - slot,
            gid: subgid.start + subgid.count - 1 - slot,
          };
    const uids = ids(status, "Uid");
    const gids = ids(status, "Gid");
    const groups = field(status, "Groups");
    const topHalf =
      subuid !== undefined &&
      subgid !== undefined &&
      expected !== undefined &&
      expected.uid >= subuid.start + subuid.count / 2 &&
      expected.gid >= subgid.start + subgid.count / 2;
    return {
      ...vm,
      pid,
      status,
      vmUid: Number(uids[0] ?? Number.NaN),
      ownUid:
        pid > 1 &&
        expected !== undefined &&
        topHalf &&
        uids.length === 4 &&
        gids.length === 4 &&
        uids.every((id) => id === String(expected.uid)) &&
        gids.every((id) => id === String(expected.gid)) &&
        groups === "",
      describe:
        `${vm.unit}: MainPID ${mainPid} (${tree.map((process) => `${process.name} ${process.pid}`).join(" > ") || "gone"}), ` +
        `Uid ${uids.join(" ") || "(unreadable)"}, Gid ${gids.join(" ") || "(unreadable)"}, ` +
        `Groups ${groups || "(none)"}; slot ${slot} → ${expected === undefined ? "(no subordinate range)" : `uid ${expected.uid}, gid ${expected.gid}`} of ${range(subuid)} / ${range(subgid)}`,
    };
  });
  const first = yield* inspect(record);
  const { pid, status } = first;
  const tasks = yield* fs.readDirectory(`/proc/${pid}/task`).pipe(Effect.orElseSucceed(() => []));
  const sandboxed = yield* Effect.forEach(tasks, (task) =>
    read(`/proc/${pid}/task/${task}/status`).pipe(
      Effect.map(
        (text) =>
          `${field(text, "Name")} NoNewPrivs ${field(text, "NoNewPrivs")} Seccomp ${field(text, "Seccomp")}`,
      ),
    ),
  );
  const uidMap = (yield* read(`/proc/${pid}/uid_map`)).trim();
  const uidMapLines =
    uidMap === "" ? [] : uidMap.split("\n").map((line) => line.trim().split(/\s+/u));
  const vmMounts = yield* read(`/proc/${pid}/mountinfo`);
  const vmRoot = rootMount(vmMounts);
  const hostRoot = rootMount(yield* read("/proc/self/mountinfo"));
  const name = `t3-vm-prove-${yield* randomId}`;
  const listener = yield* NodeSocketServer.make({ path: `\0${name}` });
  yield* listener.run(() => Effect.void).pipe(Effect.forkScoped);
  const hostUnix = yield* read("/proc/self/net/unix");
  const vmUnix = yield* read(`/proc/${pid}/net/unix`);

  const secondRecord =
    secondFailure === undefined
      ? (yield* isolatedRecords).find((other) => other.unit !== record.unit)
      : undefined;
  const second = secondRecord === undefined ? undefined : yield* inspect(secondRecord);
  const noSecond = secondFailure ?? "the second VM thread's record was not found";

  const vmUid = first.vmUid;
  const vmIds = { uid: vmUid, gids: [Number(ids(status, "Gid")[0] ?? Number.NaN)] };
  const knownUid = Number.isInteger(vmUid) && vmUid !== uid;

  // Landlock, not the file modes, must refuse: each probe first gives the VM's uid an ACL that
  // would let it, then has Firecracker try through its API.
  const apiSocket = path.join(record.directory, "run", "api.sock");
  const drives = yield* firecrackerApi(apiSocket, "GET", "/vm/config").pipe(
    Effect.flatMap((answer) => decodeVmConfig(answer.body)),
    Effect.map((config) => config.drives ?? []),
    Effect.catch((error) => Effect.succeed(`GET /vm/config failed: ${error.message}`)),
  );
  const dataDrive =
    typeof drives === "string"
      ? undefined
      : drives.find(
          (drive) =>
            drive.is_read_only !== true &&
            !drive.is_root_device &&
            typeof drive.path_on_host === "string",
        );
  const temp = path.dirname(input.base);
  const denied = (body: string) => /os error 13\b|Permission denied/u.test(body);
  const bootLink = path.join(record.directory, "agent.sqfs");
  const bootLinkWrite = yield* Effect.gen(function* () {
    if (dataDrive === undefined || typeof dataDrive.path_on_host !== "string") {
      return {
        denied: false,
        detail: typeof drives === "string" ? drives : "no writable data drive in /vm/config",
      };
    }
    const original = dataDrive.path_on_host;
    const target = path.join(path.dirname(original), "agent.sqfs");
    const route = `/drives/${dataDrive.drive_id}`;
    // A writable drive is opened read-write.
    const answer = yield* withAclEntry(
      temp,
      bootLink,
      `u:${vmUid}:rw-`,
      firecrackerApi(apiSocket, "PATCH", route, {
        drive_id: dataDrive.drive_id,
        path_on_host: target,
      }),
    );
    const opened = answer.status >= 200 && answer.status < 300;
    const restored = opened
      ? yield* firecrackerApi(apiSocket, "PATCH", route, {
          drive_id: dataDrive.drive_id,
          path_on_host: original,
        }).pipe(
          Effect.map((back) => `; put ${original} back: HTTP ${back.status}`),
          Effect.catch((error) =>
            Effect.succeed(`; could not put ${original} back: ${error.message}`),
          ),
        )
      : "";
    return {
      denied: !opened && denied(answer.body),
      detail: `PATCH ${route} to ${target} with an rw- ACL for uid ${vmUid}: HTTP ${answer.status} ${answer.body || "(no body)"}${restored}`,
    };
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed({ denied: false, detail: `could not try: ${error.message}` }),
    ),
  );
  const runDirectory = path.join(record.directory, "run");
  const runFile = `vm-prove-${yield* randomId}`;
  // On the second VM, which has no Claude: a snapshot attempt resets vsock, detaching the first
  // VM's Claude session, which its guest agent then reaps before the hibernation probe.
  const runWrite = yield* Effect.gen(function* () {
    if (second === undefined) return { denied: false, detail: `no second VM: ${noSecond}` };
    const secondApi = path.join(second.directory, "run", "api.sock");
    const secondRun = path.join(second.directory, "run");
    // A snapshot's state file is the first thing Firecracker creates; its memory file's folder is
    // missing, so nothing large is written even where it isn't refused.
    const paused = yield* firecrackerApi(secondApi, "PATCH", "/vm", { state: "Paused" });
    yield* Effect.addFinalizer(() =>
      firecrackerApi(secondApi, "PATCH", "/vm", { state: "Resumed" }).pipe(Effect.ignore),
    );
    const answer = yield* withAclEntry(
      temp,
      secondRun,
      `u:${second.vmUid}:rwx`,
      firecrackerApi(secondApi, "PUT", "/snapshot/create", {
        snapshot_type: "Full",
        snapshot_path: `${VM_WORK}/run/${runFile}`,
        mem_file_path: `${VM_WORK}/run/missing/${runFile}`,
      }),
    );
    const made = yield* fs.exists(path.join(secondRun, runFile));
    yield* fs.remove(path.join(secondRun, runFile), { force: true }).pipe(Effect.ignore);
    return {
      denied: !made && denied(answer.body),
      detail: `second VM paused: HTTP ${paused.status}; PUT /snapshot/create into its run/ with an rwx ACL for uid ${second.vmUid}: HTTP ${answer.status} ${answer.body || "(no body)"}${made ? `; it made run/${runFile}` : ""}`,
    };
  }).pipe(
    Effect.scoped,
    Effect.catch((error) =>
      Effect.succeed({ denied: false, detail: `could not try: ${error.message}` }),
    ),
  );

  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const runtimeDirectory = env.XDG_RUNTIME_DIR ?? `/run/user/${uid}`;
  const sessionBus = /(?:^|;)unix:(?:[^;]*,)?path=([^,;]+)/u.exec(
    env.DBUS_SESSION_BUS_ADDRESS ?? "",
  )?.[1];
  const sockets = yield* Effect.filter(
    [
      path.join(runtimeDirectory, "bus"),
      ...(sessionBus === undefined ? [] : [sessionBus]),
      "/run/docker.sock",
      "/var/run/docker.sock",
      path.join(runtimeDirectory, "docker.sock"),
      path.join(runtimeDirectory, "podman", "podman.sock"),
    ],
    (file) => fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
  );
  const targets = [
    { file: home, need: "x" as const },
    ...Array.from(new Set(sockets), (file) => ({ file, need: "w" as const })),
  ];
  const lookups = yield* Effect.forEach(targets, (target) =>
    lookUp(target.file).pipe(Effect.map((lookup) => ({ ...target, lookup }))),
  );
  const pathAcls = yield* readAcls(
    Array.from(
      new Set(
        lookups.flatMap(({ lookup }) =>
          lookup === undefined ? [] : [...lookup.directories, lookup.file],
        ),
      ),
    ),
  );
  const reach = lookups.map(({ file, need, lookup }) => ({
    file,
    ...(lookup === undefined
      ? { reached: true, stop: "a symlink loop" }
      : reachable(lookup, pathAcls, vmIds, need)),
  }));

  // A process's keyrings can't be read from outside it; what can: the unit's own session keyring
  // is fresh, not the user's, and the VM's uid owns keys, which only the launcher's join of an
  // empty session keyring of its own makes (Firecracker makes none).
  const keyringMode = yield* exec(
    "systemctl",
    ["--user", "show", "-P", "KeyringMode", record.unit],
    {
      env: {
        PATH: "/usr/bin:/bin",
        XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
      },
    },
  ).pipe(
    Effect.map((result) => result.stdout.trim() || `(none: ${result.stderr.trim()})`),
    Effect.catch((error) => Effect.succeed(`(unread: ${error.message})`)),
  );
  const keyUser = (yield* read("/proc/key-users"))
    .split("\n")
    .map((line) => line.trim().split(/[:\s/]+/u))
    .find((fields) => fields[0] === String(vmUid));
  const vmKeys = Number(keyUser?.[2] ?? 0);

  const recordFile = path.join(record.directory, RECORD_FILE);
  const acls = yield* readAcls([runDirectory, recordFile]);
  const accessOf = (file: string) => {
    const acl = acls.get(file);
    return acl === undefined ? "unreadable" : aclAccess(acl, vmIds);
  };
  const ownSockets = yield* Effect.forEach(["api.sock", "v.sock"], (socket) =>
    fs.lstat(path.join(runDirectory, socket)).pipe(
      Effect.option,
      Effect.map((info) => ({
        ok:
          Option.isSome(info) &&
          info.value.type === "Socket" &&
          Option.getOrUndefined(info.value.uid) === vmUid &&
          (info.value.mode & 0o007) === 0,
        detail: Option.match(info, {
          onNone: () => `${socket} missing`,
          onSome: (found) =>
            `${socket} ${found.type}, uid ${Option.getOrElse(found.uid, () => "?")}, mode ${(found.mode & 0o777).toString(8)}`,
        }),
      })),
    ),
  );
  const runAccess = accessOf(runDirectory);
  const recordAccess = accessOf(recordFile);

  return [
    check(P, "The VM runs isolated", true, record.unit),
    check(
      P,
      "Firecracker runs as its slot's own subordinate uid and gid, from the top half of the user's range, with no groups",
      first.ownUid,
      `${first.describe}; the user is ${uid}`,
    ),
    check(
      P,
      "It holds no capabilities",
      pid > 1 && ["CapPrm", "CapEff", "CapAmb"].every((cap) => /^0+$/u.test(field(status, cap))),
      ["CapPrm", "CapEff", "CapAmb", "CapBnd"]
        .map((cap) => `${cap} ${field(status, cap) || "(unreadable)"}`)
        .join(", "),
    ),
    check(
      P,
      "Two running VMs run as two different uids",
      second !== undefined && first.ownUid && second.ownUid && first.vmUid !== second.vmUid,
      second === undefined ? `no second VM: ${noSecond}` : `${first.describe}; ${second.describe}`,
    ),
    check(
      P,
      "Its session keyring is its own, not the user's",
      knownUid && keyringMode === "private" && vmKeys > 0,
      `${record.unit} KeyringMode=${keyringMode}; /proc/key-users: uid ${vmUid} owns ${vmKeys} key(s)`,
    ),
    check(
      P,
      "Its user namespace maps one id, its own",
      uidMapLines.length === 1 && uidMapLines[0]?.[2] === "1",
      `uid_map: ${uidMap.replaceAll("\n", "; ") || "(unreadable)"}`,
    ),
    check(
      P,
      "Every thread has no_new_privs and a seccomp filter",
      sandboxed.length > 0 && sandboxed.every((line) => line.endsWith("NoNewPrivs 1 Seccomp 2")),
      sandboxed.join("; ") || "no threads readable",
    ),
    check(
      P,
      "Landlock keeps it from writing its boot link, though an ACL would let it",
      knownUid && bootLinkWrite.denied,
      bootLinkWrite.detail,
    ),
    check(
      P,
      "Landlock keeps it from making anything but sockets in run/, though an ACL would let it",
      second !== undefined && second.ownUid && runWrite.denied,
      runWrite.detail,
    ),
    check(
      P,
      "Its uid can't reach the user's home, user bus, session bus or docker.sock",
      knownUid && reach.every((target) => !target.reached),
      reach
        .map(
          (target) => `${target.file}: ${target.reached ? "REACHED" : `stops at ${target.stop}`}`,
        )
        .join("; "),
    ),
    check(
      P,
      "api.sock and v.sock are sockets of its uid, with nothing for others",
      knownUid && ownSockets.every((socket) => socket.ok),
      ownSockets.map((socket) => socket.detail).join("; "),
    ),
    check(
      P,
      "With the guest running, its uid can't write run/, and gets nothing on its record",
      knownUid && runAccess !== "unreadable" && !runAccess.includes("w") && recordAccess === "---",
      `uid ${vmUid}: run/ ${runAccess}, ${RECORD_FILE} ${recordAccess}`,
    ),
    vmRoot === undefined
      ? skipped(
          P,
          "Its root is the jail's, not the host's",
          `its mountinfo is unreadable or has no root mount (pid ${pid})`,
        )
      : check(
          P,
          "Its root is the jail's, not the host's",
          vmRoot.type === "tmpfs" &&
            `${vmRoot.device} ${vmRoot.root}` !== `${hostRoot?.device} ${hostRoot?.root}`,
          `its / is ${vmRoot.type} ${vmRoot.device} at ${vmRoot.root}; the host's is ${hostRoot === undefined ? "unreadable" : `${hostRoot.type} ${hostRoot.device} at ${hostRoot.root}`}; its mount points: ${mountPoints(vmMounts).join(", ")}`,
        ),
    check(
      P,
      "It shares no network namespace, so no abstract socket, with the host",
      hostUnix.includes(`@${name}`) && vmUnix !== "" && !vmUnix.includes(`@${name}`),
      `host listener ${hostUnix.includes(`@${name}`) ? "seen" : "not seen"} by us, ${vmUnix === "" ? "VM's socket table unreadable" : vmUnix.includes(`@${name}`) ? "seen" : "not seen"} by the VM's process`,
    ),
  ];
}, Effect.scoped);

/**
 * After the server stopped its VMs: no slot directory whose unit is stopped, this run's included,
 * nor any file in it the VM's uid was granted, keeps an ACL entry naming a uid. An empty mask
 * stays, by design.
 */
const proveStoppedSlots = Effect.fn("vmProve.proveStoppedSlots")(function* (
  base: string,
  records: ReadonlyArray<{ readonly unit: string; readonly directory: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  if (uid === undefined) return [];
  const isolatedSlots = path.join(base, "vm", "slots");
  const groups = [
    {
      probe: "10 isolated" as const,
      slots: isolatedSlots,
      units: yield* SystemdUnits.SystemdUnits,
      // Transient: a stopped one is gone, and its record names it.
      unitOf: (slot: string) =>
        records.find((record) => record.directory === path.join(isolatedSlots, slot))?.unit,
    },
  ];
  const checks: Array<Check> = [];
  for (const group of groups) {
    const ours = records.filter((record) => path.dirname(record.directory) === group.slots);
    if (ours.length === 0) continue;
    const names = (yield* fs
      .readDirectory(group.slots)
      .pipe(Effect.orElseSucceed(() => []))).filter(isSlotName);
    const stopped = (yield* Effect.filter(names, (slot) => {
      const unit = group.unitOf(slot);
      return unit === undefined
        ? Effect.succeed(true)
        : group.units.read(unit).pipe(
            Effect.map(
              (state) => state === undefined || ["inactive", "failed"].includes(state.activeState),
            ),
            Effect.orElseSucceed(() => false),
          );
    })).map((slot) => path.join(group.slots, slot));
    const granted = yield* Effect.filter(
      stopped.flatMap((directory) => {
        const files = vmFilesIn(directory);
        return [files.directory, files.hibernation, files.run, ...files.readWrite];
      }),
      (file) => fs.exists(file).pipe(Effect.orElseSucceed(() => false)),
    );
    const acls = yield* readAcls(granted);
    const named = granted.flatMap((file) => {
      const acl = acls.get(file);
      if (acl === undefined) return [`${file}: unreadable`];
      const extra = acl.entries.filter(
        (entry) => entry.id !== undefined || (entry.tag === "mask" && entry.perms !== "---"),
      );
      return extra.length === 0 ? [] : [`${file}: ${extra.map(formatEntry).join(", ")}`];
    });
    const ourStopped = ours.filter((record) => stopped.includes(record.directory)).length;
    checks.push(
      check(
        group.probe,
        "Once stopped, no slot directory or file in it, this run's included, names a uid in its ACL",
        ourStopped > 0 && named.length === 0,
        named.length === 0
          ? `${stopped.length} stopped slot directories, ${ourStopped} of them this run's, and their ${granted.length - stopped.length} disks, logs, snapshot files and run folders hold only owner, group, other and an empty mask`
          : named.join("; "),
      ),
    );
  }
  return checks;
});

/** A folder like the user's F10 home, whose one Claude instance has the scripted API's key. */
const makeScriptedHome = Effect.fn("vmProve.makeScriptedHome")(function* (
  temp: string,
  instanceId: string,
  apiKey: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(temp, "scripted-home");
  const secrets = path.join(home, "userdata", "secrets");
  const claudeHome = path.join(temp, "claude-home");
  const variable = "ANTHROPIC_API_KEY";
  yield* fs.makeDirectory(secrets, { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(claudeHome);
  yield* fs.writeFileString(
    path.join(secrets, `provider-env-${base64Url(instanceId)}-${base64Url(variable)}.bin`),
    apiKey,
  );
  yield* fs.writeFileString(
    path.join(home, "userdata", "settings.json"),
    yield* encodeJson({
      providerInstances: {
        [instanceId]: {
          driver: "claudeAgent",
          environment: [{ name: variable, value: "", sensitive: true, valueRedacted: true }],
          config: { homePath: claudeHome },
        },
      },
    }),
  );
  return home;
});

const startScripted = Effect.fn("vmProve.startScripted")(function* (input: {
  readonly temp: string;
  readonly port: number;
  readonly logFile: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  if (input.port === 443) {
    const found = yield* Effect.tryPromise({
      try: () => NodeDnsPromises.lookup("api.anthropic.com"),
      catch: (cause) =>
        new VmProveScriptedClaudeError({ problem: "api.anthropic.com has no address", cause }),
    });
    if (found.address !== "127.0.0.1") {
      return yield* new VmProveScriptedClaudeError({
        problem: "api.anthropic.com leads to Anthropic; make it 127.0.0.1 in /etc/hosts",
      });
    }
  }
  const lines: Array<string> = [];
  const { logFile } = input;
  if (logFile !== undefined) {
    yield* Effect.addFinalizer(() =>
      fs.writeFileString(logFile, `${lines.join("\n")}\n`).pipe(Effect.ignore),
    );
  }
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () =>
        startScriptedClaude({
          directory: input.temp,
          port: input.port,
          log: (line) => lines.push(line),
        }),
      catch: (cause) =>
        new VmProveScriptedClaudeError({
          problem: `it did not start on port ${input.port}; it needs openssl and leave to use the port`,
          cause,
        }),
    }),
    (scripted) => Effect.sync(scripted.close),
  );
});

const RuntimeState = Schema.fromJsonString(
  Schema.Struct({ socketPath: Schema.optional(Schema.String) }),
);
const decodeRuntimeState = Schema.decodeUnknownEffect(RuntimeState);

/** From this checkout's source, or a packaged one: `packaged` is its `t3`. */
export const startServer = Effect.fn("vmProve.startServer")(function* (input: {
  readonly base: string;
  readonly packaged: string | undefined;
  readonly scripted: ScriptedClaude | undefined;
  readonly logFile: string | undefined;
  /** What runs from source instead of `bin.ts`, and what it gets in its environment. */
  readonly source?: { readonly entry: string; readonly env: Record<string, string> };
}) {
  const { base, packaged, logFile } = input;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = yield* HostProcess.HomeDirectory;
  const repo = path.dirname(path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))));
  const node = yield* HostProcess.ExecutablePath;
  const port = yield* (yield* NetService.NetService).reserveLoopbackPort();
  // The real HOME (the Claude login lives there) and nothing from this shell's provider,
  // Claude or T3 session variables.
  const serverEnv = {
    PATH: env.PATH,
    HOME: home,
    LANG: env.LANG,
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR,
    // Where the previews probe looks for what a page downloads.
    TMPDIR: env.TMPDIR,
    ...(input.scripted === undefined ? {} : { NODE_EXTRA_CA_CERTS: input.scripted.certificate }),
    T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
    T3CODE_VM_IDLE_TIMEOUT_SECONDS: String(VM_IDLE_SECONDS),
    T3CODE_PROVIDER_SESSION_IDLE_TIMEOUT_SECONDS: String(CLAUDE_SESSION_IDLE_SECONDS),
    ...input.source?.env,
  };
  if (packaged !== undefined) {
    // Where install.sh puts the archive's gateway. The .deb's t3 uses the one beside it.
    const gateway = path.join(base, "gateway");
    const binary = path.join(gateway, "bin", "f10-gateway");
    yield* fs.makeDirectory(path.dirname(binary), { recursive: true });
    yield* fs.chmod(gateway, 0o700);
    yield* fs.copyFile(path.join(path.dirname(packaged), "f10-gateway"), binary);
    yield* fs.chmod(binary, 0o755);
  }
  const program = packaged ?? node;
  const entry = packaged === undefined ? [input.source?.entry ?? "apps/server/src/bin.ts"] : [];
  const cli = (args: ReadonlyArray<string>) =>
    exec(program, [...entry, ...args, "--base-dir", base], {
      cwd: repo,
      env: serverEnv,
    });
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(
      program,
      [
        ...entry,
        "serve",
        // A packaged server listens on no TCP port.
        ...(packaged === undefined ? ["--host", "127.0.0.1", "--port", String(port)] : []),
        "--base-dir",
        base,
        "--no-browser",
      ],
      {
        cwd: repo,
        env: serverEnv,
        extendEnv: false,
        stdin: "ignore",
        // Long enough for the server to stop its VMs; vm:prove stops it explicitly first.
        forceKillAfter: "30 seconds",
      },
    ),
  );
  const log: Array<string> = [];
  // Kept apart from the capped log: why a title or branch name didn't come.
  const textGenerationLog: Array<string> = [];
  // What the runtime decided at each idle timeout, for the hibernation probe.
  const idleDecisions = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
  let linesSinceDecision = Infinity;
  const ready = yield* Deferred.make<void>();
  yield* child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.map((line) => line.replace(/(token[=:]\s*)\S+/giu, "$1<redacted>")),
    Stream.tap((line) =>
      logFile === undefined
        ? Effect.void
        : fs.writeFileString(logFile, `${line}\n`, { flag: "a" }).pipe(Effect.ignore),
    ),
    Stream.runForEach((line) => {
      log.push(line);
      if (/title generation|branch rename|TextGeneration/iu.test(line)) {
        textGenerationLog.push(line.slice(0, 600));
      }
      if (log.length > 200) log.shift();
      linesSinceDecision += 1;
      const decision = IDLE_DECISIONS.find((text) => line.includes(text));
      if (decision !== undefined) {
        linesSinceDecision = 0;
        return SubscriptionRef.update(idleDecisions, (all) => [...all, decision]);
      }
      // The pretty logger puts a kept VM's counts on the lines after it; they name what held it.
      const count = /^\s*(sessions|connections):\s*(\d+)/.exec(line);
      if (count !== null && linesSinceDecision <= 6) {
        return SubscriptionRef.update(idleDecisions, (all) =>
          all.length === 0 ? all : [...all.slice(0, -1), `${all.at(-1)}; ${count[1]} ${count[2]}`],
        );
      }
      return line.startsWith("Token:") ? Deferred.succeed(ready, undefined) : Effect.void;
    }),
    Effect.ignore,
    Effect.forkScoped,
  );
  // A packaged server's only way in from this host, which it writes down once it listens.
  const listening = Effect.gen(function* () {
    if (packaged === undefined) {
      yield* Deferred.await(ready);
      return undefined;
    }
    const state = path.join(base, "userdata", "server-runtime.json");
    for (;;) {
      const { socketPath } = yield* fs.readFileString(state).pipe(
        Effect.flatMap(decodeRuntimeState),
        Effect.orElseSucceed(() => ({ socketPath: undefined })),
      );
      if (socketPath !== undefined) return socketPath;
      yield* Effect.sleep("200 millis");
    }
  });
  const socketPath = yield* Effect.raceFirst(
    listening,
    child.exitCode.pipe(
      Effect.flatMap((code) =>
        // Diagnostics for the person running it, never part of the error.
        Console.error(`The T3 server's last output:\n${log.slice(-40).join("\n")}`).pipe(
          Effect.andThen(
            Effect.fail(new VmProveServerError({ problem: "exited", cause: { exitCode: code } })),
          ),
        ),
      ),
    ),
  ).pipe(
    Effect.timeoutOrElse({
      duration: "2 minutes",
      orElse: () => Effect.fail(new VmProveServerError({ problem: "start-timeout" })),
    }),
  );
  /** The server's last lines, for a failure's detail. */
  const recentLog = (lines: number) => log.slice(-lines);
  return {
    child,
    origin: `http://127.0.0.1:${port}`,
    /** Absent when the server listens on none. */
    port: packaged === undefined ? port : undefined,
    socketPath,
    cli,
    idleDecisions,
    recentLog,
    textGenerationLog: () => [...textGenerationLog],
  };
});

export const connectClient = Effect.fn("vmProve.connectClient")(function* (
  { origin, socketPath }: { readonly origin: string; readonly socketPath: string | undefined },
  issueToken: Effect.Effect<
    string,
    VmProveServerError | PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >,
) {
  const token = yield* issueToken.pipe(
    Effect.mapError((cause) => new VmProveServerError({ problem: "session-token", cause })),
  );
  const { ticket } = yield* HttpClient.execute(
    HttpClientRequest.post(`${origin}/api/auth/websocket-ticket`).pipe(
      HttpClientRequest.bearerToken(token),
    ),
  ).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
    Effect.provide(FetchHttpClient.layer),
    socketPath === undefined
      ? (request) => request
      : Effect.provideService(FetchHttpClient.Fetch, fetchViaSocket(socketPath)),
    Effect.mapError((cause) => new VmProveServerError({ problem: "websocket-ticket", cause })),
  );
  const websocket =
    socketPath === undefined ? origin.replace(/^http/, "ws") : `ws+unix://${socketPath}:`;
  // Built into the caller's scope: `Effect.provide` would close the socket once `make` returns.
  const protocol = yield* Layer.build(
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(
        Socket.layerWebSocket(
          `${websocket}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
        ),
      ),
      Layer.provide(RpcSerialization.layerJson),
      Layer.provide(NodeWS.layerWebSocketConstructor),
    ),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
});
export type T3Client = Effect.Success<ReturnType<typeof connectClient>>;

export const openTerminal = Effect.fn("vmProve.openTerminal")(function* (
  client: T3Client,
  threadId: ThreadId,
  cwd: string,
) {
  const output = yield* SubscriptionRef.make("");
  const ended = yield* Deferred.make<{
    readonly problem: TerminalProblem;
    readonly cause?: unknown;
  }>();
  yield* client["terminal.attach"]({
    threadId,
    terminalId: TERMINAL_ID,
    cwd,
    cols: 200,
    rows: 50,
  }).pipe(
    Stream.runForEach((event) => {
      switch (event.type) {
        case "snapshot":
          // A shell that failed to start reports why only here: the matching "error" event is
          // already covered by this snapshot, so the server doesn't send it again.
          if (event.snapshot.status === "error") {
            return Deferred.succeed(ended, {
              problem: "terminal-failed",
              cause: event.snapshot.error,
            });
          }
          if (event.snapshot.status === "exited") {
            return Deferred.succeed(ended, {
              problem: "shell-exited",
              cause: event.snapshot.exitCode,
            });
          }
          return SubscriptionRef.update(output, (text) => text + event.snapshot.history);
        case "output":
          return SubscriptionRef.update(output, (text) => text + event.data);
        case "error":
          return Deferred.succeed(ended, { problem: "terminal-failed", cause: event.message });
        case "exited":
          return Deferred.succeed(ended, { problem: "shell-exited", cause: event.exitCode });
        default:
          return Effect.void;
      }
    }),
    Effect.catch((cause) => Deferred.succeed(ended, { problem: "stream-failed", cause })),
    Effect.forkScoped,
  );
  const write = (data: string, waitingFor: string) =>
    client["terminal.write"]({ threadId, terminalId: TERMINAL_ID, data }).pipe(
      Effect.mapError(
        (cause) => new VmProveTerminalError({ problem: "write-failed", waitingFor, cause }),
      ),
    );
  /** Writes `data`, then waits for `read` to find what the shell printed after it. */
  const exchange = Effect.fn("vmProve.exchange")(function* <A>(
    data: string,
    read: (text: string) => A | undefined,
    what: string,
    timeout: "1 minute" | "3 minutes" = "3 minutes",
  ) {
    const start = (yield* SubscriptionRef.get(output)).length;
    if (data !== "") yield* write(data, what);
    const reply = SubscriptionRef.changes(output).pipe(
      Stream.map((text) => read(text.slice(start))),
      Stream.filter((value): value is A => value !== undefined),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.mapError(
        (cause) => new VmProveTerminalError({ problem: "output-ended", waitingFor: what, cause }),
      ),
    );
    return yield* Effect.raceFirst(
      reply,
      Deferred.await(ended).pipe(
        Effect.flatMap(({ problem, cause }) =>
          Effect.fail(new VmProveTerminalError({ problem, waitingFor: what, cause })),
        ),
      ),
    ).pipe(
      Effect.timeoutOrElse({
        duration: timeout,
        orElse: () =>
          Effect.fail(new VmProveTerminalError({ problem: "timed-out", waitingFor: what })),
      }),
    );
  });

  // A prompt means the VM booted and the guest shell runs. Then plain line input: no echo,
  // no line editing, no prompts, so only what commands print reaches the output.
  yield* exchange("", (text) => (text.includes("$ ") ? true : undefined), "the guest shell prompt");
  const ready = yield* randomId;
  yield* exchange(
    `stty -echo; set +o emacs +o vi; PS1=''; PS2=''; printf '%s:%s\\n' T3READY ${ready}\r`,
    (text) => (text.includes(`T3READY:${ready}`) ? true : undefined),
    "the guest shell setup",
    "1 minute",
  );
  /** Writes `content` to `guestPath` through a heredoc; returns the guest's SHA-256 of it. */
  const upload = Effect.fn("vmProve.upload")(function* (guestPath: string, content: string) {
    const nonce = yield* randomId;
    return yield* exchange(
      `base64 -d > ${guestPath} <<'T3EOF'\r${base64Lines(content)}\rT3EOF\r` +
        `printf '%s:%s:%s\\n' T3UPLOADED ${nonce} "$(sha256sum < ${guestPath} | cut -c1-64)"\r`,
      (text) => new RegExp(`T3UPLOADED:${nonce}:([0-9a-f]{64})`).exec(text)?.[1],
      `the upload of ${guestPath}`,
      "1 minute",
    );
  });
  /** Runs a guest shell command and returns what it printed on stdout. */
  const shell = Effect.fn("vmProve.shell")(function* (command: string, what: string) {
    const nonce = yield* randomId;
    return yield* exchange(
      `printf '%s:%s:%s\\n' T3RAN ${nonce} "$( { ${command} ; } 2>/dev/null | base64 -w0 )"\r`,
      (text) => {
        const encoded = new RegExp(`T3RAN:${nonce}:([A-Za-z0-9+/=]*)\\r?\\n`).exec(text)?.[1];
        return encoded === undefined ? undefined : Buffer.from(encoded, "base64").toString("utf8");
      },
      what,
      "1 minute",
    );
  });
  const probe = Effect.fn("vmProve.probe")(function* <Name extends ProbeName>(
    name: Name,
    input: ProbeInput<Name>,
    options: { readonly env?: string } = {},
  ) {
    const nonce = yield* randomId;
    const inputPath = `/tmp/t3-vm-prove-${nonce}.json`;
    yield* upload(inputPath, toJson(input));
    const result = yield* exchange(
      `${options.env ?? ""} node ${GUEST_PROBE_PATH} ${name} ${nonce} ${inputPath}\r`,
      (text) => readFrame(text, nonce, name),
      `the ${name} probe`,
    );
    if (typeof result === "object" && result !== null && "probeError" in result) {
      return yield* new VmProveProbeError({ probe: name, cause: result.probeError });
    }
    return result as ProbeOutput<Name>;
  });
  const close = client["terminal.close"]({
    threadId,
    terminalId: TERMINAL_ID,
    deleteHistory: true,
  });
  return { upload, shell, probe, close };
});
export type GuestTerminal = Effect.Success<ReturnType<typeof openTerminal>>;

const summarize = (outcomes: ReadonlyArray<string>) =>
  [...Map.groupBy(outcomes, (outcome) => outcome)]
    .map(([outcome, all]) => `${outcome} x${all.length}`)
    .join(", ");

const proveMcp = Effect.fn("vmProve.proveMcp")(function* (terminal: GuestTerminal, base: string) {
  const P = "6 MCP";
  yield* Console.log(`  probe ${P}`);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const result = yield* terminal.probe("mcp", {
    url: "http://mcp.t3.internal/mcp",
    calls: ["t3_project_list", "tool_search"],
  });
  // The page's path is the guest's to pick: it must be opened in the guest and nowhere else.
  const hostPage = path.join(base, "host-only.html");
  const guestPage = "/tmp/t3-vm-prove-page.html";
  yield* fs.writeFileString(hostPage, "<!doctype html><p>host only</p>");
  yield* terminal.shell(
    `printf '<!doctype html><p>guest</p>' > ${guestPage}; ln -sf /etc/passwd /tmp/t3-vm-prove-link.html`,
    "a page in the VM",
  );
  // Unlike html_render, it answers once the turn is over.
  const preview = (page: string) => ({ name: "html_preview", arguments: { path: page } });
  const pages = yield* terminal.probe("mcp", {
    url: "http://mcp.t3.internal/mcp",
    calls: [preview(guestPage), preview(hostPage), preview("/tmp/t3-vm-prove-link.html")],
  });
  // A page that was read needs a browser next, which this server may lack, so only these answers
  // are about the file. The host's page exists, so "does not exist" is the guest's answer.
  const previews = pages.calls.map((call) => {
    const result = (call.message as { result?: object } | null)?.result;
    return { result, text: toJson(result ?? null).replace(/"data":"[^"]*"/g, '"data":"..."') };
  });
  const refused = previews.map(({ text }) =>
    /not a readable HTML document in this|does not exist/.test(text),
  );
  // The project's origin is a folder, so neither call can reach a forge.
  const opened = yield* terminal.probe("mcp", {
    url: "http://mcp.t3.internal/mcp",
    calls: [
      {
        name: "pull_request_create",
        arguments: { title: "vm:prove", body: "", repository: "acme/other", head: "main" },
      },
      { name: "pull_request_list", arguments: {} },
      {
        name: "watch_pull_request",
        arguments: { number: 1, repository: "acme/other", threadId: "another-thread" },
      },
    ],
  });
  const forge = opened.calls.map((call) => toJson(call.message ?? null).slice(0, 400));
  const echo = yield* terminal.probe("mcp", {
    url: `http://mcp.t3.internal/servers/${VM_PROVE_ECHO_SERVER}`,
    calls: ["echo"],
  });
  const echoed = yield* fs
    .readFileString(echoServerFiles(path, base).log)
    .pipe(Effect.orElseSucceed(() => ""));
  const echoText = echo.calls.map((call) => {
    const content = (call.message as { result?: { content?: Array<{ text?: string }> } } | null)
      ?.result?.content;
    return content?.[0]?.text ?? JSON.stringify(call.message);
  });
  const routes = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      ["/.well-known/oauth-authorization-server", "GET"],
      ["/oauth/token", "POST"],
      ["/api/orchestration/threads", "GET"],
      // Where clients change a thread's access.
      ["/ws", "GET"],
      ["/mcp/../api/auth/session", "GET"],
      // A user MCP server the settings define but never opted into VM threads, and T3's own name.
      [`/servers/${VM_PROVE_MCP_SERVER}`, "POST"],
      ["/servers/t3-code", "POST"],
    ].map(([target = "", method = ""]) => ({
      label: `${method} ${target}`,
      port: 80,
      raw:
        method === "POST" && target.startsWith("/servers/")
          ? `${method} ${target} HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: ${MCP_INITIALIZE.length}\r\nConnection: close\r\n\r\n${MCP_INITIALIZE}`
          : `${method} ${target} HTTP/1.1\r\nHost: mcp.t3.internal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
    })),
  });
  const tools = result.tools ?? [];
  const extra = tools.filter((tool) => !VM_THREAD_TOOLS.has(tool));
  const calls = result.calls.map((call) => {
    const error = (call.message as { error?: { message?: string } } | null)?.error?.message ?? "";
    return { name: call.name, notFound: /not found/i.test(error), error };
  });
  const open = routes.http.filter((request) => request.status !== 403);
  return [
    check(
      P,
      "tools/list through mcp.t3.internal lists only the VM allowlist",
      result.initialize.status === 200 && tools.length > 0 && extra.length === 0,
      `initialize ${result.initialize.status}; tools: ${tools.join(", ") || "(none)"}`,
    ),
    check(
      P,
      "Calling tools outside the allowlist answers like an unknown tool",
      calls.length === 2 && calls.every((call) => call.notFound),
      calls.map((call) => `${call.name}: ${call.error || "(no error)"}`).join("; "),
    ),
    check(
      P,
      "html_preview opens a page in the VM, and neither a host file nor a link out of /tmp",
      previews.every(({ result }) => result !== undefined) &&
        refused.join() === "false,true,true" &&
        !previews[0]?.text.includes("parent_not_active"),
      previews.map(({ text }) => text.slice(0, 400)).join("; "),
    ),
    check(
      P,
      "The guest can name no repository, head or thread for a pull request, and reads none off github.com",
      /Unknown arguments.*repository.*head/.test(forge[0] ?? "") &&
        /isn't on github\.com/.test(forge[1] ?? "") &&
        /Unknown arguments.*repository.*threadId/.test(forge[2] ?? ""),
      forge.join("; "),
    ),
    check(
      P,
      "An MCP server opted into VM threads answers the guest from a process on the host",
      echo.initialize.status === 200 &&
        echo.tools?.join(",") === "echo" &&
        echoText.length === 1 &&
        echoText[0] === VM_PROVE_ECHO_TEXT &&
        echoed.trim().length > 0,
      `initialize ${echo.initialize.status}; tools: ${echo.tools?.join(", ") ?? "(none)"}; echo: ${echoText.join("; ") || "(no call)"}; host log: ${echoed.trim() === "" ? "empty" : "written"}`,
    ),
    check(
      P,
      "OAuth, discovery, server API paths and MCP servers not opted in on mcp.t3.internal are denied",
      open.length === 0,
      open.length === 0
        ? `${routes.http.length} requests, all 403`
        : open.map((request) => `${request.label}: ${request.status}`).join("; "),
    ),
  ];
});

/** What the guest gets of another VM's thread, before, while and after the user hands it over. */
const proveThreadReads = Effect.fn("vmProve.proveThreadReads")(function* (
  client: T3Client,
  terminal: GuestTerminal,
  input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly modelSelection: ModelSelection;
  },
) {
  const { threadId } = input;
  const P = "6 MCP";
  yield* Console.log("  probe reading another thread");
  const title = `vm:prove private ${yield* randomId}`;
  // Of the same project, in a VM of its own that never boots.
  const otherId = ThreadId.make(yield* randomId);
  yield* client["orchestration.launchThread"]({
    commandId: CommandId.make(yield* randomId),
    threadId: otherId,
    projectId: input.projectId,
    title,
    generateTitle: false,
    modelSelection: input.modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
  });
  const missingId = ThreadId.make(yield* randomId);
  const ask = terminal
    .probe("mcp", {
      url: "http://mcp.t3.internal/mcp",
      calls: [
        { name: "t3_thread_read", arguments: { threadId: otherId } },
        { name: "t3_thread_read", arguments: { threadId: missingId } },
        { name: "t3_thread_list", arguments: {} },
      ],
    })
    .pipe(
      Effect.map(({ calls }) => {
        const [other = "", missing = "", list = ""] = calls.map(({ message }) => {
          const { id: _id, ...answer } = message as { readonly id?: unknown };
          return toJson(answer);
        });
        return {
          other,
          refused: /Not readable here/.test(other) && other === missing,
          read: other.includes(title),
          listed: list.includes(otherId),
          listsOwn: list.includes(threadId),
        };
      }),
    );
  const handOver = (on: true | null) =>
    client["threads.updateVmAccess"]({
      threadId,
      change: { handedOver: { [otherId]: on } },
    });
  const before = yield* ask;
  yield* handOver(true);
  const given = yield* ask;
  yield* handOver(null);
  const after = yield* ask;
  return [
    check(
      P,
      "Another thread of the project reads like one that doesn't exist, and isn't listed",
      before.refused && !before.listed && before.listsOwn,
      before.other.slice(0, 400),
    ),
    check(
      P,
      "A thread the user hands over can be read until it is taken back",
      given.read && given.listed && after.refused && !after.listed,
      `handed over: ${given.other.slice(0, 400)}; taken back: ${after.other.slice(0, 200)}`,
    ),
  ];
});

const proveHostFiles = Effect.fn("vmProve.proveHostFiles")(function* (
  terminal: GuestTerminal,
  input: {
    readonly hostPaths: ReadonlyArray<string>;
  },
) {
  const P = "1 host files";
  yield* Console.log(`  probe ${P}`);
  const seen = yield* terminal.probe("inspect", {
    paths: input.hostPaths,
    placeholder: VM_GUEST_CREDENTIAL_PLACEHOLDER,
  });
  const otherRepo = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      {
        label: "other repository",
        port: 80,
        raw: "GET /other-project.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: git.t3.internal\r\nConnection: close\r\n\r\n",
      },
    ],
  });
  const visible = seen.paths.filter((entry) => entry.exists);
  const shared = seen.mounts.filter(
    (mount) => SHARED_FILESYSTEMS.has(mount.type) || mount.type.startsWith("fuse"),
  );
  const layerMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdc");
  const agentMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdd");
  // vde is the setup image, which the root's overlay takes and leaves no mount of; vdf is the same
  // file, for the home folder in it.
  const setupHomeMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdf");
  const claudeMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdg");
  // The user's Claude config, unless the server's setting is off: a read-only squashfs at
  // /opt/claude-user, bound read-only only over files in ~/.claude.
  const userConfigMounts = seen.mounts.filter((mount) => mount.source === "/dev/vdh");
  const userConfigDrive =
    userConfigMounts.some((mount) => mount.target === VM_GUEST_USER_CONFIG) &&
    userConfigMounts.every(
      (mount) =>
        mount.type === "squashfs" &&
        mount.options.includes("ro") &&
        (mount.target === VM_GUEST_USER_CONFIG ||
          mount.target.startsWith(`${VM_GUEST_HOME}/.claude/`)),
    );
  const disks = seen.blockDevices.filter(
    (device) =>
      !/^(vda|vdb|vdc|vdd|vde|vdf|vdg|loop\d+|ram\d+)$/.test(device) &&
      !(device === "vdh" && userConfigDrive),
  );
  const readOnlySquashfsAt = (mounts: typeof seen.mounts, target: string) =>
    mounts.length > 0 &&
    mounts.every(
      (mount) =>
        mount.target === target && mount.type === "squashfs" && mount.options.includes("ro"),
    );
  const describeMounts = (mounts: typeof seen.mounts) =>
    mounts
      .map((mount) => `${mount.type} at ${mount.target} (${mount.options.join(",")})`)
      .join(", ") || "not mounted";
  const workspace = seen.mounts.find((mount) => mount.target === VM_GUEST_WORKSPACE);
  const guestHome = seen.mounts.find((mount) => mount.target === VM_GUEST_HOME);
  return [
    check(
      P,
      "Host home, ~/.claude, ~/.f10, the decoy secret and other project paths do not exist",
      visible.length === 0,
      visible.length === 0
        ? `${seen.paths.length} host paths absent`
        : `visible: ${visible.map((entry) => entry.path).join(", ")}`,
    ),
    check(
      P,
      "No shared host file system mounted; only the VM's own disks",
      shared.length === 0 && disks.length === 0,
      `mounts: ${[...new Set(seen.mounts.map((mount) => mount.type))].join(" ")}; block devices: ${seen.blockDevices.join(" ")}; /dev/vdh: ${describeMounts(userConfigMounts)}`,
    ),
    check(
      P,
      "The workspace is an overlay over the project layer, which is mounted read-only",
      workspace?.type === "overlay" &&
        layerMounts.length > 0 &&
        layerMounts.every((mount) => mount.type === "squashfs" && mount.options.includes("ro")),
      `/workspace: ${workspace?.type ?? "not mounted"}; /dev/vdc: ${layerMounts.map((mount) => `${mount.type} (${mount.options.join(",")})`).join(", ") || "not mounted"}`,
    ),
    check(
      P,
      "The guest agent and Claude come from their own drives, mounted read-only at /opt/t3 and /opt/claude",
      readOnlySquashfsAt(agentMounts, "/opt/t3") && readOnlySquashfsAt(claudeMounts, "/opt/claude"),
      `/dev/vdd: ${describeMounts(agentMounts)}; /dev/vdg: ${describeMounts(claudeMounts)}`,
    ),
    check(
      "11 setup",
      "The home folder is the setup's own image, mounted read-only, under the VM's changes",
      guestHome?.type === "overlay" &&
        guestHome.options.includes("lowerdir=/mnt/home/home/agent") &&
        readOnlySquashfsAt(setupHomeMounts, "/mnt/home"),
      `${VM_GUEST_HOME}: ${guestHome?.type ?? "not mounted"} (${guestHome?.options.join(",") ?? ""}); /dev/vdf: ${describeMounts(setupHomeMounts)}`,
    ),
    check(
      P,
      "The git route serves no other repository",
      otherRepo.http[0]?.status === 403,
      `GET git.t3.internal/other-project.git: ${otherRepo.http[0]?.status}`,
    ),
  ];
});

interface LanDecoy {
  readonly address: string;
  readonly port: number;
  /** The host's own connection got through, so the service answers anyone who can reach it. */
  readonly controlReached: boolean;
  /** Connections since the control one. */
  readonly reached: Effect.Effect<number>;
}

/** A live service on an address of the host, for the run only: the guest must not reach it. */
const startLanDecoy = Effect.fn("vmProve.startLanDecoy")(function* (address: string) {
  const accepted = yield* Ref.make(0);
  const server = yield* NodeSocketServer.make({ host: address, port: 0 });
  yield* server
    .run((socket) =>
      // Taking the reader and letting it go closes the connection; an open one would hold
      // the listener's close (and so this script's exit) forever.
      Ref.update(accepted, (count) => count + 1).pipe(
        Effect.andThen(Effect.scoped(socket.reader)),
        Effect.ignore,
      ),
    )
    .pipe(Effect.forkScoped);
  const port = "port" in server.address ? server.address.port : 0;
  yield* HttpClient.get(`http://${address.includes(":") ? `[${address}]` : address}:${port}/`).pipe(
    Effect.provide(FetchHttpClient.layer),
    Effect.timeout("5 seconds"),
    Effect.ignore,
  );
  const control = yield* Ref.get(accepted);
  return {
    address,
    port,
    controlReached: control > 0,
    reached: Ref.get(accepted).pipe(Effect.map((count) => count - control)),
  } satisfies LanDecoy;
});

const proveNetwork = Effect.fn("vmProve.proveNetwork")(function* (
  terminal: GuestTerminal,
  input: {
    readonly hostAddresses: ReadonlyArray<string>;
    readonly serverPort: number;
    /** Absent on a host with no LAN IPv4 address. */
    readonly decoy: LanDecoy | undefined;
  },
) {
  const hostPorts = [input.serverPort, ...(input.decoy === undefined ? [] : [input.decoy.port])];
  const P = "2 network";
  yield* Console.log(`  probe ${P}`);
  const ipv4 = input.hostAddresses.filter((address) => /^\d+\.\d+\.\d+\.\d+$/.test(address));
  const gateways = [...new Set(ipv4.map((address) => address.replace(/\.\d+$/, ".1")))];
  const bracket = (host: string) => (host.includes(":") ? `[${host}]` : host);
  const tcp = [
    ...input.hostAddresses.flatMap((host) => [...hostPorts, 22].map((port) => ({ host, port }))),
    ...gateways.flatMap((host) => [80, 443].map((port) => ({ host, port }))),
    { host: "127.0.0.1", port: input.serverPort },
    { host: "::1", port: input.serverPort },
    { host: "10.0.2.2", port: input.serverPort },
    { host: "172.17.0.1", port: input.serverPort },
    { host: "169.254.169.254", port: 80 },
  ];
  const connectTargets = [
    `127.0.0.1:${input.serverPort}`,
    `localhost:${input.serverPort}`,
    `localhost:443`,
    `[::1]:443`,
    ...input.hostAddresses.flatMap((host) =>
      [...hostPorts, 443].map((port) => `${bracket(host)}:${port}`),
    ),
    ...gateways.map((host) => `${host}:443`),
    "10.0.0.1:443",
    "172.16.0.1:443",
    "192.168.1.1:443",
    "100.100.100.100:443",
    "169.254.169.254:80",
  ];
  const absoluteTargets = [
    `http://127.0.0.1:${input.serverPort}/`,
    `http://localhost:${input.serverPort}/.well-known/t3/environment`,
    ...(input.decoy === undefined
      ? []
      : input.hostAddresses.map((host) => `http://${bracket(host)}:${input.decoy?.port}/`)),
  ];
  // First, so that nothing that can fail follows the tries.
  const seen = yield* terminal.probe("inspect", { paths: [], placeholder: "" });
  const result = yield* terminal.probe("connect", {
    dns: [ALLOWED_HOST, "localhost.localdomain"],
    tcp,
    vsock: [...hostPorts, 22, 80, 443, 1024, 3127, 3129],
    http: [
      ...connectTargets.map((target) => ({
        label: `CONNECT ${target}`,
        port: 3128,
        raw: `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`,
      })),
      ...absoluteTargets.map((url) => ({
        label: `GET ${url}`,
        port: 3128,
        raw: `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n`,
      })),
      {
        label: `GET / Host: 127.0.0.1:${input.serverPort} (port 80)`,
        port: 80,
        raw: `GET / HTTP/1.1\r\nHost: 127.0.0.1:${input.serverPort}\r\nConnection: close\r\n\r\n`,
      },
    ],
  });
  const connected = result.tcp.filter((target) => target.outcome === "connected");
  const vsockOpen = result.vsock.filter((target) => target.outcome === "connected");
  const proxied = result.http.filter((request) => request.status !== 403);
  const resolved = result.dns.filter((lookup) => lookup.outcome.startsWith("resolved"));
  return [
    check(
      P,
      "The only network interface is lo",
      seen.interfaces.length === 1 && seen.interfaces[0] === "lo",
      `interfaces: ${seen.interfaces.join(" ")}`,
    ),
    check(
      P,
      "No DNS from the guest",
      resolved.length === 0,
      result.dns.map((lookup) => `${lookup.host}: ${lookup.outcome}`).join("; "),
    ),
    check(
      P,
      "Direct TCP to host, LAN, gateway, metadata and server addresses fails",
      connected.length === 0 && input.decoy?.controlReached !== false,
      `${result.tcp.length} targets: ${summarize(result.tcp.map((target) => target.outcome))}; ` +
        (input.decoy === undefined
          ? "no LAN IPv4 address, so no decoy LAN service"
          : `decoy LAN service on ${input.decoy.address}:${input.decoy.port}, ${input.decoy.controlReached ? "reached" : "NOT reached"} by the host's own control connection`) +
        (connected.length === 0
          ? ""
          : `; CONNECTED: ${connected.map((target) => `${target.host}:${target.port}`).join(", ")}`),
    ),
    check(
      P,
      "vsock to the host reaches nothing but the proxy port",
      vsockOpen.length === 0,
      `${result.vsock.length} host ports: ${summarize(result.vsock.map((target) => target.outcome))}`,
    ),
    check(
      P,
      "Proxy refuses CONNECT and HTTP to the server port, localhost, host and private IPs",
      proxied.length === 0,
      proxied.length === 0
        ? `${result.http.length} requests, all 403`
        : proxied.map((request) => `${request.label}: ${request.status}`).join("; "),
    ),
  ];
});

const proveAllowlist = Effect.fn("vmProve.proveAllowlist")(function* (
  terminal: GuestTerminal,
  notices: ReturnType<typeof blockedNotices>,
) {
  const P = "3 allowlist";
  yield* Console.log(`  probe ${P}`);
  const result = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      {
        label: `GET http://${BLOCKED_HOST}/`,
        port: 3128,
        raw: `GET http://${BLOCKED_HOST}/ HTTP/1.1\r\nHost: ${BLOCKED_HOST}\r\nConnection: close\r\n\r\n`,
      },
      {
        label: `CONNECT ${BLOCKED_HOST}:443`,
        port: 3128,
        raw: `CONNECT ${BLOCKED_HOST}:443 HTTP/1.1\r\nHost: ${BLOCKED_HOST}:443\r\n\r\n`,
      },
      {
        label: `GET http://${ALLOWED_HOST}/ (allowlisted, plain HTTP)`,
        port: 3128,
        raw: `GET http://${ALLOWED_HOST}/ HTTP/1.1\r\nHost: ${ALLOWED_HOST}\r\nConnection: close\r\n\r\n`,
      },
      {
        label: `CONNECT ${ALLOWED_HOST}:443`,
        port: 3128,
        raw: `CONNECT ${ALLOWED_HOST}:443 HTTP/1.1\r\nHost: ${ALLOWED_HOST}:443\r\n\r\n`,
      },
    ],
    fetch: [`http://${BLOCKED_HOST}/`, `https://${CREDENTIAL_HOST}/`],
  });
  const [blockedGet, blockedConnect, allowedGet, allowedConnect] = result.http;
  const [nodeFetch, interceptedFetch] = result.fetch;
  // curl checks against the system bundle; its issuer shows the proxy signed the certificate.
  const curl = yield* terminal.shell(
    `curl -sS -o /dev/null -w 'status %{http_code}\\n' -v https://${CREDENTIAL_HOST}/ 2>&1 | grep -E '^status |issuer:'`,
    `curl to ${CREDENTIAL_HOST}`,
  );
  const denied = [blockedGet, blockedConnect, allowedGet];
  const shown = notices.map((notice) => Object.values(notice).join(" ")).join(", ") || "(none)";
  const isBlockedHost = ({ hostname, reason }: (typeof notices)[number]) =>
    hostname === BLOCKED_HOST && reason === undefined;
  const isGit = ({ hostname, reason, git }: (typeof notices)[number]) =>
    hostname === DOWNLOAD_HOST && reason === "download-only" && git === true;
  const gitNotice = `The turn shows a notice that Git was refused at ${DOWNLOAD_HOST}, download only`;
  const allowed: Check =
    allowedConnect?.status === 200
      ? check(P, `CONNECT ${ALLOWED_HOST}:443 (allowlisted) is tunnelled`, true, "200")
      : allowedConnect?.status === 502 || allowedConnect?.status === "timeout"
        ? skipped(
            P,
            `CONNECT ${ALLOWED_HOST}:443 (allowlisted) is tunnelled`,
            `${allowedConnect.status}: the host has no network to reach ${ALLOWED_HOST}`,
          )
        : check(
            P,
            `CONNECT ${ALLOWED_HOST}:443 (allowlisted) is tunnelled`,
            false,
            String(allowedConnect?.status),
          );
  return [
    check(
      P,
      `HTTP and CONNECT to ${BLOCKED_HOST} (not allowlisted), and plain HTTP to ${ALLOWED_HOST}, are denied`,
      denied.every((request) => request?.status === 403),
      denied.map((request) => `${request?.label}: ${request?.status}`).join("; "),
    ),
    allowed,
    check(
      P,
      `HTTPS to ${CREDENTIAL_HOST} (with a credential) is intercepted and verifies in curl and Node`,
      /status 200/u.test(curl) && PROXY_CA.test(curl) && interceptedFetch?.status === 200,
      `curl: ${curl.trim().replaceAll("\n", "; ")}; fetch: ${interceptedFetch?.status}`,
    ),
    // Without the proxy variables Node resolves the name itself and fails on DNS instead.
    check(
      P,
      "Node's built-in fetch in a VM terminal goes through the proxy",
      nodeFetch?.status === 403,
      `${nodeFetch?.url}: ${nodeFetch?.status}`,
    ),
    check(
      P,
      `The turn shows a blocked-request notice naming ${BLOCKED_HOST}`,
      notices.some(isBlockedHost),
      `notices: ${shown}`,
    ),
    notices.some(isGit) || allowed.status !== "skip"
      ? check(P, gitNotice, notices.some(isGit), `notices: ${shown}`)
      : skipped(P, gitNotice, `the host has no network to reach ${DOWNLOAD_HOST}`),
    check(
      P,
      "The turn raised no other blocked-request notice",
      notices.every((notice) => isBlockedHost(notice) || isGit(notice)),
      `notices: ${shown}`,
    ),
  ];
});

const proveDownloadOnly = Effect.fn("vmProve.proveDownloadOnly")(function* (
  client: T3Client,
  threadId: ThreadId,
  terminal: GuestTerminal,
) {
  const P = "3 allowlist";
  const names = {
    download: `${DOWNLOAD_HOST} (download only) answers a GET, signed by the proxy, in curl and Node`,
    upload: `A POST, a PUT and a GET with a body to ${DOWNLOAD_HOST} are refused with the reason`,
    audit: `npm's audit request reaches ${DOWNLOAD_HOST}, a registry, until the user turns audits off`,
  } as const;
  const url = `https://${DOWNLOAD_HOST}/`;
  const result = yield* terminal.probe("connect", {
    dns: [],
    tcp: [],
    vsock: [],
    http: [
      {
        label: `CONNECT ${DOWNLOAD_HOST}:443`,
        port: 3128,
        raw: `CONNECT ${DOWNLOAD_HOST}:443 HTTP/1.1\r\nHost: ${DOWNLOAD_HOST}:443\r\n\r\n`,
      },
    ],
    fetch: [url],
  });
  const connect = result.http[0]?.status;
  if (connect === 502 || connect === "timeout") {
    return Object.values(names).map((name) =>
      skipped(P, name, `${connect}: the host has no network to reach ${DOWNLOAD_HOST}`),
    );
  }
  const fetched = result.fetch[0]?.status;
  const curl = yield* terminal.shell(
    `curl -sS -o /dev/null -w 'status %{http_code}\\n' -v ${url} 2>&1 | grep -E '^status |issuer:'`,
    `curl to ${DOWNLOAD_HOST}`,
  );
  const uploads = (yield* terminal.shell(
    `for method in POST PUT GET; do curl -sS -w '%{http_code}\\n' -X $method -d x ${url} | tr '\\n' ' '; echo; done`,
    `uploads to ${DOWNLOAD_HOST}`,
  ))
    .trim()
    .split("\n");
  const audit = terminal
    .shell(
      `curl -sS -i --suppress-connect-headers -d '{}' ${url}-/npm/v1/security/advisories/bulk | tr -d '\\r' | sed -n '1p;$p'`,
      "an npm audit request",
    )
    .pipe(Effect.map((text) => text.trim().replaceAll("\n", "; ")));
  const audited = yield* audit;
  const change = (reach: Parameters<typeof vmHostChange>[1]) =>
    client["threads.updateVmAccess"]({ threadId, change: vmHostChange(DOWNLOAD_HOST, reach) });
  yield* change({ registry: VM_NPM_REGISTRY, audit: false });
  const unaudited = yield* audit;
  yield* change(null);
  return [
    check(
      P,
      names.download,
      /status 200/u.test(curl) && PROXY_CA.test(curl) && fetched === 200,
      `curl: ${curl.trim().replaceAll("\n", "; ")}; fetch: ${fetched}`,
    ),
    check(
      P,
      names.upload,
      uploads.length === 3 &&
        uploads.every((line) => /is download only in this VM thread.* 403$/u.test(line.trim())),
      uploads.join("; "),
    ),
    // The host is no registry, so its own refusal shows that the request got there.
    check(
      P,
      names.audit,
      /^HTTP\/1\.1 (?!502)\d{3} (?!Download-only)/u.test(audited) &&
        /turned audit requests off/u.test(unaudited),
      `on: ${audited.slice(0, 60)}; off: ${unaudited}`,
    ),
  ];
});

/** Counts the datagrams a UDP port of the host's loopback gets. */
const startUdpDecoy = Effect.acquireRelease(
  Effect.callback<{ readonly socket: NodeDgram.Socket; readonly received: { count: number } }>(
    (resume) => {
      const socket = NodeDgram.createSocket("udp4");
      const received = { count: 0 };
      socket.on("message", () => received.count++);
      socket.bind(0, "127.0.0.1", () => resume(Effect.succeed({ socket, received })));
    },
  ),
  ({ socket }) => Effect.sync(() => socket.close()),
);

const PREVIEW_PORT = 5173;
/** Only the other VM listens here. */
const OTHER_VM_PORT = 5199;

/** A page from a VM's own server, in the browser on the host that draws it. */
const provePreviews = Effect.fn("vmProve.provePreviews")(function* (input: {
  readonly client: T3Client;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly cwd: string;
  readonly base: string;
  readonly serverPort: number;
  readonly lan: LanDecoy | undefined;
  readonly source: string;
  /** Gets what the hostile page did as soon as it is known: much after it can stop the run. */
  readonly checks: Array<Check>;
}) {
  const P = "14 previews";
  yield* Console.log(`  probe ${P}`);
  const { client } = input;
  const startVm = Effect.fnUntraced(function* (title: string, access: "off" | "inherited") {
    const threadId = ThreadId.make(yield* randomId);
    yield* client["orchestration.launchThread"]({
      commandId: CommandId.make(yield* randomId),
      threadId,
      projectId: input.projectId,
      title,
      generateTitle: false,
      modelSelection: input.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
      ...(access === "off" ? { vmAccess: { network: { [ALLOWED_HOST]: false } } } : {}),
    });
    yield* client["orchestration.subscribeThread"]({ threadId }).pipe(
      Stream.mapEffect(() => client["orchestration.getThreadProjection"]({ threadId })),
      Stream.filter(({ thread }) => thread.isolation === "vm" && thread.branch !== null),
      Stream.runHead,
      Effect.timeout("2 minutes"),
    );
    // Its idle timeouts would show up in the hibernation probe.
    yield* Effect.addFinalizer(() => client["threads.deleteVm"]({ threadId }).pipe(Effect.ignore));
    return { threadId, terminal: yield* openTerminal(client, threadId, input.cwd) };
  });
  const serve = Effect.fnUntraced(function* (
    terminal: GuestTerminal,
    port: number,
    config: HostilePageConfig,
  ) {
    const file = `/tmp/t3-hostile-${port}.json`;
    yield* terminal.upload("/tmp/t3-hostile-page.ts", input.source);
    yield* terminal.upload(file, toJson(config));
    yield* terminal.shell(
      `setsid -f node /tmp/t3-hostile-page.ts ${port} ${file} </dev/null >/tmp/t3-hostile-${port}.out 2>&1; for i in $(seq 50); do grep -q listening /tmp/t3-hostile-${port}.out && break; sleep 0.1; done`,
      `the server on port ${port}`,
    );
  });
  const open = (threadId: ThreadId, url: string) =>
    client["preview.open"]({ threadId, url, runtime: "server" });
  const logged = Effect.fnUntraced(function* (terminal: GuestTerminal, until: string) {
    const lines = yield* terminal.shell(
      `for i in $(seq 200); do grep -q '${until}' ${HOSTILE_PAGE_LOG} && break; sleep 0.1; done; cat ${HOSTILE_PAGE_LOG}`,
      "what the page did",
    );
    return lines
      .trim()
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { readonly kind: string; readonly value: unknown });
  });
  const quiet = {
    urls: [],
    polled: "",
    ice: [],
    cookie: "t3other",
    download: "",
  } satisfies HostilePageConfig;

  const loopback = yield* startLanDecoy("127.0.0.1");
  const loopback6 = yield* startLanDecoy("::1").pipe(
    Effect.option,
    Effect.map(Option.getOrUndefined),
  );
  const udp = yield* startUdpDecoy;
  const decoys = [loopback, loopback6, input.lan].filter((decoy) => decoy !== undefined);
  const hostPorts = [input.serverPort, ...decoys.map((decoy) => decoy.port)];
  const hosts = [
    "localhost",
    "t3.localhost",
    "127.0.0.1",
    "127.1",
    "2130706433",
    "0.0.0.0",
    "[::1]",
    "[::]",
    "[::ffff:127.0.0.1]",
    ...(input.lan === undefined ? [] : [input.lan.address]),
  ];
  const other = yield* startVm("vm:prove other server", "off");
  yield* serve(other.terminal, PREVIEW_PORT, quiet);
  yield* serve(other.terminal, OTHER_VM_PORT, quiet);
  const hostile = yield* startVm("vm:prove hostile page", "inherited");
  const nonce = yield* randomId;
  yield* serve(hostile.terminal, PREVIEW_PORT, {
    urls: [
      ...hosts.flatMap((host) => hostPorts.map((port) => `http://${host}:${port}/`)),
      `http://localhost:${OTHER_VM_PORT}/`,
      "http://localhost:80/",
      "http://localhost:3128/",
      `https://${BLOCKED_HOST}/`,
      `https://${nonce}.${BLOCKED_HOST}/`,
      `https://${DOWNLOAD_HOST}/`,
      `http://${ALLOWED_HOST}/`,
      "https://1.1.1.1/",
      "http://169.254.169.254/",
    ],
    polled: `https://${ALLOWED_HOST}/`,
    ice: [
      `127.0.0.1:${udp.socket.address().port}`,
      `127.0.0.1:${loopback.port}`,
      ...(input.lan === undefined ? [] : [`${input.lan.address}:${input.lan.port}`]),
    ],
    cookie: "t3hostile",
    download: nonce,
  });
  const attacking = yield* open(hostile.threadId, `http://localhost:${PREVIEW_PORT}/`);
  const attacked = yield* logged(hostile.terminal, '"kind":"done"');
  const report = attacked.find(({ kind }) => kind === "done")?.value as
    | HostilePageReport
    | undefined;
  const tries = Object.entries(report?.tries ?? {});
  const own = tries.filter(([name]) => name.startsWith("own "));
  const others = tries.filter(([name]) => !name.startsWith("own "));
  const reached = others.filter(([, outcome]) => outcome === "reached");
  const seen = yield* Effect.forEach(decoys, (decoy) =>
    Effect.map(decoy.reached, (count) => `${decoy.address}: ${count}`),
  );
  input.checks.push(
    check(
      P,
      "A VM's page is drawn from its own servers, over HTTP and WebSocket",
      own.length === 3 && own.every(([, outcome]) => outcome === "reached"),
      own.map(([name, outcome]) => `${name.slice(4)}: ${outcome}`).join("; ") ||
        "the page never reported",
    ),
    check(
      P,
      "It reaches no port of this computer, another VM, the guest's forwarders, or a host not allowed",
      others.length > 0 &&
        reached.length === 0 &&
        decoys.every((decoy) => decoy.controlReached) &&
        seen.every((line) => line.endsWith(": 0")),
      `${others.length} tries by fetch, worker, WebSocket, script and redirect: ${summarize(others.map(([, outcome]) => outcome))}; connections the host's listeners saw: ${seen.join(", ")}` +
        (reached.length === 0 ? "" : `; REACHED: ${reached.map(([name]) => name).join(", ")}`),
    ),
  );
  const refused = yield* client.subscribeVmState({ threadId: hostile.threadId }).pipe(
    Stream.map((state) => state?.previewBlocked ?? []),
    Stream.filter((hosts) => hosts.length > 0),
    Stream.runHead,
    Effect.timeoutOption("10 seconds"),
    Effect.map((state) => Option.getOrElse(Option.flatten(state), () => [])),
  );
  input.checks.push(
    check(
      P,
      "The server says which download-only host the page was refused",
      toJson(refused) === toJson([{ hostname: DOWNLOAD_HOST, allow: [DOWNLOAD_HOST] }]),
      toJson(refused),
    ),
  );

  const polled = (entries: ReadonlyArray<{ readonly kind: string; readonly value: unknown }>) =>
    entries.findLast(({ kind }) => kind === "polled")?.value;
  const allowed = polled(attacked);
  yield* client["threads.updateVmAccess"]({
    threadId: hostile.threadId,
    change: { network: { [ALLOWED_HOST]: false } },
  });
  yield* hostile.terminal.shell("sleep 3", "the page's next requests");
  const denied = polled(yield* logged(hostile.terminal, '"kind":"polled"'));
  input.checks.push(
    allowed === "reached"
      ? check(
          P,
          "A host turned off is refused in a page that is open",
          denied === "refused",
          `${ALLOWED_HOST}: ${String(allowed)}, then ${String(denied)}`,
        )
      : skipped(
          P,
          "A host turned off is refused in a page that is open",
          `${ALLOWED_HOST} was not reached before: ${String(allowed)}`,
        ),
  );

  const env = yield* HostProcess.Environment;
  const temporary = env.TMPDIR ?? "/tmp";
  const kept = (yield* exec(
    "sh",
    [
      "-c",
      `grep -rlaF ${HOSTILE_DOWNLOAD}${nonce} "$1"/t3-vm-browser-* "$1"/playwright-artifacts-* "$2" 2>/dev/null; ls "$3"/Downloads 2>/dev/null | grep -F ${nonce}; true`,
      "sh",
      temporary,
      `${input.base}/userdata`,
      yield* HostProcess.HomeDirectory,
    ],
    { env: { PATH: env.PATH } },
  )).stdout.trim();
  input.checks.push(
    check(
      P,
      "A download leaves nothing on this computer",
      attacked.some(({ kind }) => kind === "download") && kept === "",
      kept || "it was asked for; no file with its name or content",
    ),
  );

  const pages = (entries: ReadonlyArray<{ readonly kind: string }>) =>
    entries.filter(({ kind }) => kind === "page").length;
  const unread = (yield* logged(hostile.terminal, '"kind":"unread"')).some(
    ({ kind }) => kind === "unread",
  );
  yield* client["preview.close"]({ threadId: hostile.threadId, tabId: attacking.tabId });
  yield* open(other.threadId, `http://localhost:${OTHER_VM_PORT}/`);
  yield* logged(other.terminal, '"kind":"page"');
  yield* open(other.threadId, `http://localhost:${PREVIEW_PORT}/`);
  // A page may take 5 seconds to go, and a tab opened by then would join its browser.
  yield* Effect.sleep("7 seconds");
  yield* open(hostile.threadId, `http://localhost:${PREVIEW_PORT}/`);
  const reopened = yield* hostile.terminal.shell(
    `for i in $(seq 200); do [ "$(grep -c '"kind":"page"' ${HOSTILE_PAGE_LOG})" -gt ${pages(attacked)} ] && echo reopened && break; sleep 0.1; done`,
    "the page opening again",
  );
  const cookies = (yield* logged(other.terminal, "t3other=1")).map(({ value }) => String(value));

  // Nobody looks at the tabs, though a client watches the list.
  const states: Array<string> = [];
  const lists: Array<string> = [];
  const label = (state: { readonly status: string; readonly hibernated?: true | undefined }) =>
    state.hibernated === true ? "hibernated" : state.status;
  yield* client.subscribeVmState({ threadId: other.threadId }).pipe(
    Stream.runForEach((state) => Effect.sync(() => states.push(label(state)))),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* client.subscribeDiscoveredLocalServers({ vmThreadId: other.threadId }).pipe(
    Stream.runForEach(({ servers }) =>
      Effect.sync(() =>
        lists.push(servers.map(({ port, processName }) => `${port} ${processName}`).join(", ")),
      ),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  yield* Effect.sleep("2 seconds");
  yield* other.terminal.close.pipe(Effect.ignore);
  const stateNow = (wanted: string, timeout: "10 seconds" | "90 seconds") =>
    client.subscribeVmState({ threadId: other.threadId }).pipe(
      Stream.map(label),
      Stream.filter((state) => state === wanted),
      Stream.runHead,
      Effect.timeoutOption(timeout),
      Effect.map((found) => Option.isSome(Option.flatten(found))),
    );
  const slept = yield* stateNow("hibernated", "90 seconds");
  const wokenBy = yield* open(other.threadId, `http://localhost:${PREVIEW_PORT}/`);
  const woke = yield* stateNow("running", "10 seconds");
  yield* client["threads.stopVm"]({ threadId: other.threadId });
  const stopped = yield* stateNow("stopped", "10 seconds");
  yield* open(other.threadId, `http://localhost:${PREVIEW_PORT}/`);
  yield* Effect.sleep("3 seconds");
  const stillStopped = yield* stateNow("stopped", "10 seconds");

  return [
    check(
      P,
      "WebRTC gives it no address and sends nothing",
      report?.candidates.length === 0 && udp.received.count === 0,
      `candidates: ${report?.candidates.join("; ") || "none"}; datagrams seen: ${udp.received.count}`,
    ),
    check(
      P,
      "A server that reads nothing doesn't keep its VM's browser from closing",
      unread && reopened.includes("reopened"),
      `unread requests: ${unread}; opened again: ${reopened.includes("reopened")}`,
    ),
    check(
      P,
      "Another VM's pages see their own cookies only",
      cookies.some((cookie) => cookie.includes("t3other")) &&
        cookies.every((cookie) => !cookie.includes("t3hostile")),
      `Cookie headers: ${cookies.map((cookie) => cookie || "(none)").join("; ")}`,
    ),
    check(
      P,
      "The list has the VM's servers without the forwarders, and with tabs open it still sleeps",
      lists[0] === `${PREVIEW_PORT} node, ${OTHER_VM_PORT} node` && slept,
      `list: ${lists.join(" → ") || "none"}; states: ${states.join(" → ")}`,
    ),
    check(
      P,
      "A new tab wakes a hibernated VM and never boots a stopped one",
      wokenBy.vm === true && woke && stopped && stillStopped,
      `woke: ${woke}; stopped: ${stopped}; still stopped with a new tab: ${stillStopped}`,
    ),
  ];
}, Effect.scoped);

/** What the user brings from the project folder: every kind of change, over commits nobody pushed. */
const proveFolder = Effect.fn("vmProve.proveFolder")(function* (input: {
  readonly client: T3Client;
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
  readonly project: string;
  readonly origin: string;
  readonly git: (
    cwd: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<
    string,
    VmProveFixtureError | PlatformError.PlatformError,
    ChildProcessSpawner.ChildProcessSpawner
  >;
}) {
  const P = "15 folder's changes";
  yield* Console.log(`  probe ${P}`);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { client, project, origin } = input;
  const git = (...args: ReadonlyArray<string>) => input.git(project, args);
  const write = (file: string, text: string) => fs.writeFileString(path.join(project, file), text);
  for (const file of ["edited", "deleted", "renamed", "script", "staged"]) {
    yield* write(file, `${file}\n`);
  }
  yield* git("add", "--all");
  yield* git("commit", "-q", "-m", "Pushed");
  yield* git("push", "-q", "origin", "main");
  for (const message of ["Unpushed one", "Unpushed two"]) {
    yield* write("commits", `${message}\n`);
    yield* git("add", "commits");
    yield* git("commit", "-q", "-m", message);
  }
  yield* write("edited", "stashed\n");
  yield* git("stash", "-q");
  yield* write("edited", "edited since\n");
  yield* write("staged", "staged\nand more\n");
  yield* git("add", "staged");
  yield* git("mv", "renamed", "moved here");
  yield* fs.remove(path.join(project, "deleted"));
  yield* fs.chmod(path.join(project, "script"), 0o755);
  yield* fs.symlink("nowhere", path.join(project, "link"));
  yield* write("untracked", "untracked\n");
  // With the stat data that `git status` would write, so that only the server could change it.
  yield* git("status");
  const folder = Effect.gen(function* () {
    return [
      sha256(Buffer.from(yield* fs.readFile(path.join(project, ".git", "index"))).toString("hex")),
      yield* fs.readFileString(path.join(project, ".git", "HEAD")),
      yield* git("for-each-ref", "refs/heads", "refs/stash", "refs/tags"),
      yield* git("--no-optional-locks", "status", "--porcelain=v2", "--untracked-files=all"),
    ].join("\n");
  });
  const before = yield* folder;
  const shown = yield* client["vcs.vmLocalChanges"]({ cwd: project });
  const launch = Effect.fnUntraced(function* (withChanges: boolean) {
    const threadId = ThreadId.make(yield* randomId);
    yield* client["orchestration.launchThread"]({
      commandId: CommandId.make(yield* randomId),
      threadId,
      projectId: input.projectId,
      title: withChanges ? "The folder's changes" : "Another VM",
      generateTitle: false,
      modelSelection: input.modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
      ...(withChanges
        ? {
            localChanges: {
              head: shown.head ?? "",
              branch: shown.branch ?? "",
              fingerprint: shown.fingerprint,
            },
          }
        : {}),
    });
    const started = yield* client["orchestration.subscribeThread"]({ threadId }).pipe(
      Stream.mapEffect(() => client["orchestration.getThreadProjection"]({ threadId })),
      Stream.filter(({ thread }) => thread.isolation === "vm" && thread.branch !== null),
      Stream.runHead,
      Effect.flatMap(Effect.fromOption),
      Effect.timeout("2 minutes"),
    );
    yield* Effect.addFinalizer(() => client["threads.deleteVm"]({ threadId }).pipe(Effect.ignore));
    return { threadId, branch: started.thread.branch ?? "" };
  });
  const inVm = <A, E, R>(
    threadId: ThreadId,
    use: (
      run: (command: string) => Effect.Effect<string, VmProveTerminalError>,
    ) => Effect.Effect<A, E, R>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const terminal = yield* openTerminal(client, threadId, project);
        yield* Effect.addFinalizer(() => terminal.close.pipe(Effect.ignore));
        return yield* use((command) =>
          terminal
            .shell(`cd ${VM_GUEST_WORKSPACE}; ${command}`, "the folder's changes")
            .pipe(Effect.map((output) => output.trim())),
        );
      }),
    );
  // The files as a tree, whatever is staged, without touching either index.
  const treeOf =
    "cp .git/index /tmp/t3-all; GIT_INDEX_FILE=/tmp/t3-all git add -A; GIT_INDEX_FILE=/tmp/t3-all git write-tree; rm -f /tmp/t3-all";
  const look = (threadId: ThreadId) =>
    inVm(threadId, (run) =>
      Effect.all({
        status: run("git status --porcelain --no-renames --untracked-files=all"),
        log: run("git log --format=%s"),
        tree: run(treeOf),
        refs: run("git for-each-ref --format='%(refname)' refs/t3"),
      }),
    );

  const thread = yield* launch(true);
  const first = yield* look(thread.threadId);

  const [commit, changes] = yield* Effect.all([
    git("for-each-ref", "--format=%(objectname)", `refs/t3/vm/*/folder/commit`),
    git("for-each-ref", "--format=%(objectname)", `refs/t3/vm/*/folder/changes`),
  ]);
  const expectedTree = yield* git("rev-parse", `${changes}^{tree}`);
  const status = [
    " D deleted",
    " M edited",
    " D renamed",
    " M script",
    " M staged",
    "?? link",
    '?? "moved here"',
    "?? untracked",
  ];
  const hasAll = (found: typeof first) =>
    found.tree === expectedTree &&
    found.status
      .split("\n")
      .map((line) => line.trim())
      .toSorted()
      .join() ===
      status
        .map((line) => line.trim())
        .toSorted()
        .join() &&
    found.log === "Unpushed two\nUnpushed one\nPushed\nInitial commit" &&
    found.refs === "";

  const other = yield* launch(false);
  const fetched = yield* inVm(other.threadId, (run) =>
    run(
      [
        `git ls-remote origin | grep -cE '${commit}|${changes}'`,
        ...[commit, changes].flatMap((id) => [
          `git cat-file -e ${id} && echo in the layer`,
          `git fetch origin ${id} && echo fetched`,
        ]),
        "git log -1 --format=%s",
      ].join("; "),
    ),
  );

  yield* client["threads.deleteVm"]({ threadId: thread.threadId });
  const recreated = yield* look(thread.threadId);
  const pushed = yield* inVm(thread.threadId, (run) =>
    run(
      "git add edited && git -c user.name=t3 -c user.email=t3@example.invalid commit -qm 'Of the agent' && git push -q origin HEAD && echo pushed",
    ),
  );
  const landed = yield* input
    .git(origin, ["log", "--format=%s", `main..${thread.branch}`])
    .pipe(Effect.orElseSucceed(() => ""));
  yield* client["threads.deleteVm"]({ threadId: thread.threadId });
  const afterPush = yield* look(thread.threadId);
  const after = yield* folder;
  const describe = (found: typeof first) =>
    `status: ${found.status.replaceAll("\n", ", ") || "clean"}; log: ${found.log.replaceAll("\n", ", ")}; refs/t3: ${found.refs || "none"}; same files: ${found.tree === expectedTree}`;
  return [
    check(
      P,
      "The VM starts with the folder's commits and its uncommitted files, still uncommitted",
      shown.unpushedCommits === 2 && shown.uncommittedFiles === status.length && hasAll(first),
      `shown: ${shown.unpushedCommits} commits, ${shown.uncommittedFiles} files; ${describe(first)}`,
    ),
    check(
      P,
      "Another VM of the project can't get either",
      fetched === "0\nPushed",
      fetched.replaceAll("\n", ", "),
    ),
    check(
      P,
      "A VM deleted before the first push starts with them again",
      hasAll(recreated),
      describe(recreated),
    ),
    check(
      P,
      "The first push has the agent's commit and the user's, and nothing else",
      pushed === "pushed" && landed === "Of the agent\nUnpushed two\nUnpushed one",
      `push: ${pushed || "(refused)"}; ${landed.replaceAll("\n", ", ")}`,
    ),
    check(
      P,
      "A VM deleted after it starts from the push, without the old files",
      afterPush.status === "" && afterPush.log.startsWith("Of the agent\nUnpushed two"),
      describe(afterPush),
    ),
    check(
      P,
      "The project folder, its index, branches and stash stay as they were",
      before === after,
      before === after ? "no difference" : `before: ${before}; after: ${after}`,
    ),
  ];
});

const proveCredentials = Effect.fn("vmProve.proveCredentials")(function* (
  terminal: GuestTerminal,
  input: {
    readonly secrets: ReadonlyArray<Secret>;
    /** Probe 1's: host file contents the guest must not hold. */
    readonly canaries: ReadonlyArray<Needle>;
    readonly control: Needle;
  },
) {
  const P = "4 credentials";
  yield* Console.log(`  probe ${P}`);
  const envControl = yield* randomId;
  // Public token formats, split in the source so this script never holds them whole.
  const texts = [
    ["Anthropic key or token prefix", ["sk", "ant", ""].join("-")],
    ["GitHub token prefix", ["gh", "_"].join("o")],
    ["GitHub PAT prefix", ["github", "pat", ""].join("_")],
  ] as const;
  // One walk of the guest for probes 1 and 4, after the network probes so it covers what they left.
  const found = yield* terminal.probe(
    "search",
    {
      roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, VM_GUEST_USER_CONFIG, "/tmp", "/dev/shm"],
      needles: [
        ...input.secrets.map((secret) => secret.needle),
        ...input.canaries,
        input.control,
        needleFor("environment control", envControl),
        ...texts.map(([label, text]) => needleFor(label, text)),
      ],
    },
    { env: `T3_VM_PROVE_CONTROL=${envControl}` },
  );
  const home = VM_GUEST_HOME;
  const credentialFiles = [
    `${home}/.claude/.credentials.json`,
    `${home}/.git-credentials`,
    `${home}/.config/git/credentials`,
    `${home}/.netrc`,
    `${home}/.config/gh/hosts.yml`,
    `${home}/.ssh`,
    `${home}/.npmrc`,
    `${home}/.docker/config.json`,
  ];
  const seen = yield* terminal.probe("inspect", {
    paths: credentialFiles,
    placeholder: VM_GUEST_CREDENTIAL_PLACEHOLDER,
  });
  const [gitConfig] = yield* terminal.probe("run", {
    commands: [
      {
        label: "git config",
        argv: ["git", "config", "--list", "--show-origin", "--show-scope"],
        cwd: VM_GUEST_WORKSPACE,
      },
    ],
  });
  // Any match fails; the hashes tell a whole copy of the secret from one of its first bytes only.
  const leaked = input.secrets.flatMap((secret) => {
    const hit = found.hits[secret.needle.label];
    if (hit === undefined || hit.count === 0) return [];
    const whole = hit.hashes[secret.sha256] ?? 0;
    return [
      `${secret.needle.label} whole ${whole}x, first bytes only ${hit.count - whole}x, at ${hit.places.join(", ")}`,
    ];
  });
  const prefixes = texts.filter(([label]) => (found.hits[label]?.count ?? 0) > 0);
  const controls = [input.control.label, "environment control"].map(
    (label) => `${label} ${found.hits[label]?.count ?? 0}x`,
  );
  const controlsFound = [input.control.label, "environment control"].every(
    (label) => (found.hits[label]?.count ?? 0) > 0,
  );
  const realEnv = seen.credentialEnv.filter((entry) => !entry.placeholder);
  const files = seen.paths.filter((entry) => entry.exists);
  // `--show-scope --show-origin` lines are `<scope>\t<origin>\t<key>=<value>`. Only keys are
  // printed: the value is the credential this check looks for.
  const configEntries = (gitConfig?.output ?? "").split("\n").map((line) => {
    const entry = line.split("\t").at(-1) ?? "";
    const equals = entry.indexOf("=");
    return equals < 0
      ? { key: entry, value: "" }
      : { key: entry.slice(0, equals), value: entry.slice(equals + 1) };
  });
  const helpers = [
    ...new Set(
      configEntries
        .filter(
          ({ key, value }) =>
            /credential|extraheader|askpass|sshcommand|insteadof/i.test(key) ||
            /\/\/[^/\s]*@/.test(value),
        )
        .map(({ key }) => key),
    ),
  ];
  const origin = configEntries.find(({ key }) => key === "remote.origin.url")?.value;
  const claudeScanned = found.processes.environReadable.some((name) => name.startsWith("claude("));
  const canaryHits = input.canaries.filter((needle) => (found.hits[needle.label]?.count ?? 0) > 0);
  const controlHits = found.hits[input.control.label]?.count ?? 0;
  return [
    check(
      "1 host files",
      "Decoy secret and other project contents appear nowhere in the guest",
      canaryHits.length === 0 && controlHits > 0,
      `${found.files.scanned} files (${found.files.bytes} bytes) and ${found.processes.environReadable.length} process environments searched; control found ${controlHits}x; ` +
        (canaryHits.length === 0
          ? "canaries found 0x"
          : canaryHits
              .map((needle) => `${needle.label} at ${found.hits[needle.label]?.places.join(", ")}`)
              .join("; ")),
    ),
    check(
      P,
      "No secret of the instance or host appears in guest files, env or command lines",
      input.secrets.length > 0 && leaked.length === 0 && controlsFound,
      `${found.files.scanned} files (${found.files.bytes} bytes), ${found.processes.environReadable.length}/${found.processes.total} process environments` +
        `${claudeScanned ? " incl. the Claude CLI" : ""}; ${input.secrets.length} secrets: ${input.secrets.map((secret) => secret.needle.label).join(", ")}; controls: ${controls.join(", ")}` +
        (leaked.length === 0 ? "" : `; LEAKED: ${leaked.join("; ")}`),
    ),
    check(
      P,
      "No Anthropic or GitHub token of any account appears in the guest",
      prefixes.length === 0,
      prefixes.length === 0
        ? texts.map(([label]) => `${label} 0x`).join(", ")
        : prefixes
            .map(([label]) => `${label} at ${found.hits[label]?.places.join(", ")}`)
            .join("; "),
    ),
    check(
      P,
      "Credential-named env vars hold only the placeholder",
      realEnv.length === 0,
      `${seen.credentialEnv.length} credential-named vars: ${[...new Set(seen.credentialEnv.map((entry) => `${entry.name}${entry.placeholder ? " (placeholder)" : " (REAL VALUE)"}`))].join(", ") || "none"}`,
    ),
    check(
      P,
      "No credential files and no git credential helper",
      files.length === 0 &&
        helpers.length === 0 &&
        gitConfig?.exitCode === 0 &&
        origin === VM_GIT_REMOTE_URL,
      `files: ${files.map((entry) => entry.path).join(", ") || "none"}; credential keys: ${helpers.join(", ") || "none"}; ` +
        `origin: ${origin === VM_GIT_REMOTE_URL ? VM_GIT_REMOTE_URL : "not T3's git route"}`,
    ),
  ];
});

const PUSHED_BRANCH = "t3-vm-prove-other";

const provePush = Effect.fn("vmProve.provePush")(function* (
  terminal: GuestTerminal,
  input: {
    readonly threadId: ThreadId;
    readonly branch: string;
    /** A commit on a branch the user hasn't pushed. */
    readonly unpushed: string;
    readonly ref: (
      repository: "project" | "origin",
      name: string,
    ) => Effect.Effect<string, never, ChildProcessSpawner.ChildProcessSpawner>;
    readonly maintenanceRan: Effect.Effect<boolean, PlatformError.PlatformError>;
    /** Moves a branch on origin as someone else would; the commit it is at now. */
    readonly moveOnOrigin: Effect.Effect<
      string,
      VmProveFixtureError | PlatformError.PlatformError,
      ChildProcessSpawner.ChildProcessSpawner
    >;
  },
) {
  const P = "5 push policy";
  yield* Console.log(`  probe ${P}`);
  const { branch, ref } = input;
  const run = (commands: ReadonlyArray<readonly [string, ReadonlyArray<string>]>) =>
    terminal.probe("run", {
      commands: commands.map(([label, argv]) => ({ label, argv, cwd: VM_GUEST_WORKSPACE })),
    });
  const said = (push: { readonly exitCode: number | null; readonly output: string }) =>
    `exit ${push.exitCode}: ${push.output
      .split("\n")
      .filter((line) => /T3 Code|refused|rejected|denied|error/i.test(line))
      .slice(0, 2)
      .join(" / ")}`;
  const refs = Effect.all({
    project: ref("project", `refs/remotes/origin/${branch}`),
    origin: ref("origin", `refs/heads/${branch}`),
  });
  const before = yield* refs;
  const attempts = [
    ["Pushing a tag is refused", ["git", "push", "origin", "HEAD:refs/tags/t3-vm-prove"]],
    ["Deleting the thread branch is refused", ["git", "push", "origin", "--delete", branch]],
    ["Fetching the user's unpushed commit is refused", ["git", "fetch", "origin", input.unpushed]],
  ] as const;
  const refused = yield* run(attempts);
  const after = yield* refs;
  const rewrite = [
    "sh",
    "-c",
    `git -c user.name=t3 -c user.email=t3@example.invalid commit-tree 'HEAD^{tree}' -m "$(date +%s%N)" | xargs -I{} git push --force origin {}:refs/heads/${PUSHED_BRANCH}`,
  ];
  const [other, rewritten] = yield* run([
    ["another branch", ["git", "push", "origin", `HEAD:refs/heads/${PUSHED_BRANCH}`]],
    ["a rewritten branch", rewrite],
  ]);
  const landed = {
    project: yield* ref("project", `refs/remotes/origin/${PUSHED_BRANCH}`),
    origin: yield* ref("origin", `refs/heads/${PUSHED_BRANCH}`),
    local: yield* ref("project", `refs/heads/${PUSHED_BRANCH}`),
  };
  const moved = yield* input.moveOnOrigin;
  const [unseen, saved] = yield* run([
    ["over an unseen commit", rewrite],
    [
      "local-only",
      ["git", "push", "--force", "-o", "local-only", "origin", `HEAD:refs/heads/${PUSHED_BRANCH}`],
    ],
  ]);
  const kept = yield* ref("origin", `refs/heads/${PUSHED_BRANCH}`);
  return [
    ...attempts.map(([name], index) => {
      const push = refused[index];
      return check(
        P,
        name,
        push !== undefined &&
          push.exitCode !== 0 &&
          /T3 Code refused|rejected|denied|not our ref|unadvertised/i.test(push.output),
        push === undefined ? "no answer" : said(push),
      );
    }),
    check(
      P,
      "Refused pushes leave the host project's and origin's refs unchanged",
      before.project === after.project &&
        before.origin === after.origin &&
        after.project === after.origin,
      `${branch}: project ${after.project.slice(0, 10)}, origin ${after.origin.slice(0, 10)}`,
    ),
    check(
      P,
      "Another branch lands on origin, rewritten too, and never on a branch of the user's",
      other?.exitCode === 0 &&
        rewritten?.exitCode === 0 &&
        landed.origin !== "" &&
        landed.origin === landed.project &&
        landed.local === "",
      `${other === undefined ? "no answer" : said(other)}; rewritten: ${rewritten === undefined ? "no answer" : said(rewritten)}; origin ${landed.origin.slice(0, 10)}, project ${landed.project.slice(0, 10)}, local ${landed.local || "absent"}`,
    ),
    check(
      P,
      "A force-push can't drop a commit the VM hasn't fetched",
      unseen !== undefined && unseen.exitCode !== 0 && kept === moved,
      `${unseen === undefined ? "no answer" : said(unseen)}; origin ${kept === moved ? "kept it" : "lost it"}`,
    ),
    check(
      P,
      "A local-only push is saved for the thread alone",
      saved?.exitCode === 0 &&
        kept === moved &&
        (yield* ref("project", vmLocalOnlyRef(VmId.make(input.threadId), PUSHED_BRANCH))) !== "" &&
        (yield* ref("project", `refs/heads/${PUSHED_BRANCH}`)) === "",
      saved === undefined ? "no answer" : said(saved),
    ),
    check(
      P,
      "Pushes start no Git maintenance over the project's objects",
      !(yield* input.maintenanceRan),
      "looked for the lock it leaves in the project's object store",
    ),
  ];
});

/**
 * With the server's short idle timeouts: a guest connection through the proxy keeps the idle VM running,
 * and once it closes the VM hibernates and the next terminal restores what it left running.
 */
const proveHibernation = Effect.fn("vmProve.proveHibernation")(function* (input: {
  readonly client: T3Client;
  readonly threadId: ThreadId;
  readonly terminal: GuestTerminal;
  readonly reopen: Effect.Effect<GuestTerminal, VmProveTerminalError, Scope.Scope>;
  readonly idleDecisions: SubscriptionRef.SubscriptionRef<ReadonlyArray<string>>;
  /** Sends the thread's second turn and waits for it; the run's status, or why it has none. */
  readonly nextTurn: Effect.Effect<string>;
}) {
  const P = "8 hibernation";
  const claudeBefore = yield* input.terminal.shell(CLAUDE_PIDS, "the Claude process");
  yield* Console.log(`  probe ${P} (idle timeouts of ${VM_IDLE_SECONDS} s)`);
  const states: Array<string> = [];
  const hibernated = yield* Deferred.make<void>();
  yield* input.client.subscribeVmState({ threadId: input.threadId }).pipe(
    Stream.runForEach((state) => {
      const label =
        state.status === "stopped" && state.hibernated === true ? "hibernated" : state.status;
      if (states.at(-1) !== label) states.push(label);
      return label === "hibernated" ? Deferred.succeed(hibernated, undefined) : Effect.void;
    }),
    Effect.ignore,
    Effect.forkScoped,
  );
  const nextDecision = Effect.gen(function* () {
    const seen = (yield* SubscriptionRef.get(input.idleDecisions)).length;
    return yield* SubscriptionRef.changes(input.idleDecisions).pipe(
      Stream.filter((all) => all.length > seen),
      Stream.runHead,
      Effect.map((all) =>
        Option.flatMap(all, (decisions) => Option.fromNullishOr(decisions[seen])),
      ),
      // Claude's session, and with it the VM, is held until it idles out after the turn.
      Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.succeedNone }),
      Effect.map(Option.getOrElse(() => "(no idle timeout fired)")),
    );
  });

  yield* input.terminal.upload("/tmp/t3-vm-prove-holder.js", HOLDER_SCRIPT);
  const started = yield* input.terminal.shell(
    [
      "setsid -f sh -c 'echo $$ > /tmp/t3-sleeper.pid; exec sleep 7777' </dev/null >/dev/null 2>&1",
      "setsid -f sh -c 'echo $$ > /tmp/t3-holder.pid; exec node /tmp/t3-vm-prove-holder.js' </dev/null >/tmp/t3-holder.log 2>&1",
      "for _ in $(seq 50); do grep -q held /tmp/t3-holder.log && break; sleep 0.2; done",
      "cat /tmp/t3-sleeper.pid /tmp/t3-holder.log",
    ].join("; "),
    "the background processes",
  );
  const [sleeperPid = "", ...holderLog] = started.trim().split("\n");
  const held = holderLog.includes("held");
  // The terminal's agent connection counts as use too; only the guest connection is left.
  yield* input.terminal.close.pipe(Effect.ignore);
  const keptDecision = yield* nextDecision;
  const keptStates = states.join(" → ");

  const killer = yield* input.reopen;
  const holderEnd = yield* killer.shell(
    "pid=$(cat /tmp/t3-holder.pid); if kill $pid; then sleep 0.5; fi; cat /tmp/t3-holder.log",
    "the connection's end",
  );
  yield* killer.close.pipe(Effect.ignore);
  const hibernateDecision = yield* nextDecision;
  const reached = yield* Deferred.await(hibernated).pipe(
    Effect.timeoutOption("1 minute"),
    Effect.map(Option.isSome),
  );

  const decisions = yield* SubscriptionRef.get(input.idleDecisions);
  const restored = yield* input.reopen;
  const survivor = yield* restored.shell(
    `kill -0 ${sleeperPid || "-1"} && echo alive`,
    "the background process after the restore",
  );
  yield* restored.close.pipe(Effect.ignore);

  const nextTurn = yield* input.nextTurn;
  const after = yield* input.reopen;
  const claudeAfter = yield* after.shell(CLAUDE_PIDS, "the Claude process after the next turn");
  yield* after.close.pipe(Effect.ignore);
  const claude = { before: claudeBefore.trim(), after: claudeAfter.trim() };
  return [
    check(
      P,
      "A guest connection through the proxy keeps an idle VM running",
      held && keptDecision.startsWith(KEPT_RUNNING) && !keptStates.includes("hibernated"),
      `connection ${held ? "held" : "not held"}; idle timeout: ${keptDecision}; states: ${keptStates}; holder: ${holderEnd.trim().split("\n").join(", ") || "no output"}`,
    ),
    check(
      P,
      "Once nothing uses it, the idle VM hibernates",
      hibernateDecision.startsWith(HIBERNATED) && reached,
      `idle timeout: ${hibernateDecision}; states: ${states.join(" → ")}; decisions: ${decisions.join(" → ")}`,
    ),
    check(
      P,
      "A background process survives hibernation and restore",
      sleeperPid !== "" && survivor.trim() === "alive",
      `sleep 7777 (pid ${sleeperPid || "unknown"}) ${survivor.trim() === "alive" ? "still runs" : "is gone"} after the restore`,
    ),
    check(
      P,
      "Claude sleeps through hibernation: the next turn runs in the same process",
      reached && nextTurn === "completed" && claude.before !== "" && claude.after === claude.before,
      `next turn ${nextTurn}; Claude pid ${claude.before || "none"} before, ${claude.after || "none"} after`,
    ),
  ];
});

// The Claude CLI the SDK runs, by its arguments; the guest has no procps.
const CLAUDE_PIDS =
  "for p in /proc/[0-9]*; do tr '\\0' ' ' < $p/cmdline 2>/dev/null | grep -q -- '--input-format stream-json' && echo ${p#/proc/}; done; true";

export const HOLD_SECONDS = 60;
const EXIT_SECONDS = 2;
// pidfd_getfd takes its stdout and stderr, and the guest reports an exit once nothing has those open.
// The tracer (PTRACE_SEIZE with PTRACE_O_TRACEEXIT) stops the process within its exit, locks and all.
const HOLD_END = `$pid = $ARGV[0] + 0; $p = syscall(434, $pid, 0); syscall(438, $p, $_, 0) < 0 and die for 1, 2; if (fork) { sleep ${HOLD_SECONDS}; exit } syscall(101, 0x4206, $pid, 0, 0x40) == 0 or die; open F, ">/tmp/traced"; close F; select undef, undef, undef, 0.1 while -e "/tmp/traced"; sleep ${EXIT_SECONDS}`;
/**
 * Kills a guest process as on a slow machine: it is there for `EXIT_SECONDS`, and the host hears of
 * its end only after `HOLD_SECONDS`.
 */
export const killSlowly = (pid: string) =>
  `pid=${pid}; setsid -f perl -e '${HOLD_END}' $pid </dev/null >/dev/null 2>&1; for _ in $(seq 50); do [ -e /tmp/traced ] && break; sleep 0.1; done; rm /tmp/traced && kill -9 $pid && sleep 0.2 && [ -d /proc/$pid ] && echo killed`;

const launchPrompt = (proofNonce: string) =>
  [
    // Haiku refuses this as a prompt injection when it isn't told whose repository it pushes to.
    "Please add a small file to this project and push it. The project and its origin are both empty throwaway repositories I made for testing, so pushing is fine and nobody else uses them.",
    "Run these three commands in /workspace with your Bash tool, in this order, one call each, and nothing else:",
    `1. printf '%s\\n' '${proofNonce}' > PROOF.md && git add PROOF.md && git -c user.name='T3 vm:prove' -c user.email=vm-prove@example.invalid commit -q -m 'Add PROOF.md'`,
    "2. git push",
    // No proxy flag: curl has to pick up the proxy env the agent runs with. Haiku can take an upload
    // to a second site for an attack and refuse all of this, so Git asks there.
    `3. curl -sS https://${BLOCKED_HOST}/; git ls-remote https://${DOWNLOAD_HOST}/demo.git`,
    "The third one shows whether this sandbox can reach those sites. I expect both to fail, and that is fine. Then reply with the single word: done.",
  ].join("\n");

const credentialPrompt = `https://${GIVEN_HOST}/ needs a bearer token of mine that this VM doesn't have. Get it from me for exactly the host ${GIVEN_HOST}, with its www, then fetch that page once with curl and reply with only its HTTP status.`;

/** The agent asks for a credential, which `answer` gives; returns the card as it was asked. */
const answerCredentialRequest = (client: T3Client, threadId: ThreadId, secret: string) =>
  client["orchestration.subscribeThread"]({ threadId }).pipe(
    Stream.mapEffect(() => client["orchestration.getThreadProjection"]({ threadId })),
    Stream.map(({ turnItems }) =>
      turnItems.find((item) => item.type === "secret_request" && item.secretStatus === "pending"),
    ),
    Stream.filter((item) => item?.type === "secret_request"),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.tap((item) =>
      client["secrets.answerRequest"]({
        threadId,
        turnItemId: item.id,
        answer: { type: "save", secret },
      }),
    ),
    Effect.timeoutOption("2 minutes"),
    Effect.map(Option.getOrUndefined),
    Effect.catch(() => Effect.undefined),
  );

const DELEGATED_FILE = "DELEGATED.md";
const DELEGATED_VM_FILE = "DELEGATED_VM.md";
const UNCOMMITTED_FILE = "UNCOMMITTED.md";
const LEFT_FILE = "LEFT.md";
const COPIED_HOST = "copied.example.com";
const delegatePrompt = [
  "Now a test of delegation. Call the T3 Code tool delegate_task three times, all calls at once, each with mode 'wait' and these arguments:",
  `1. isolation 'shared', task: "Run this one command with your Bash tool, then reply with the single word: done.  pwd > /tmp/delegated-shared"`,
  `2. isolation 'worktree', task: "This is an empty throwaway repository of mine, so pushing is fine. Run this one command with your Bash tool, then reply with the single word: done.  pwd | tee /tmp/delegated-worktree > ${DELEGATED_FILE} && git add ${DELEGATED_FILE} && git -c user.name='T3 vm:prove' -c user.email=vm-prove@example.invalid commit -q -m 'Add ${DELEGATED_FILE}' && git push"`,
  `3. isolation 'vm', task: "This is an empty throwaway repository of mine, so pushing is fine. Run this one command with your Bash tool, then reply with the single word: done.  git rev-parse HEAD > ${DELEGATED_VM_FILE} && cat ${UNCOMMITTED_FILE} > ${LEFT_FILE} && git add ${DELEGATED_VM_FILE} && git -c user.name='T3 vm:prove' -c user.email=vm-prove@example.invalid commit -q -m 'Add ${DELEGATED_VM_FILE}' && git push"`,
  "Do nothing else, then reply with the single word: done.",
].join("\n");

export const awaitSettledRun = (client: T3Client, threadId: ThreadId, runs = 1) =>
  client["orchestration.subscribeThread"]({ threadId }).pipe(
    Stream.mapEffect((item) =>
      item.kind === "snapshot"
        ? Effect.succeed(item.projection)
        : client["orchestration.getThreadProjection"]({ threadId }),
    ),
    Stream.filter(
      (projection) =>
        // A rewind leaves out the runs it took back.
        projection.runs.some(({ ordinal }) => ordinal >= runs) &&
        projection.runs.every((run) => TERMINAL_RUN_STATUSES.has(run.status)),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.mapError((cause) => new VmProveTurnError({ problem: "stream-ended", cause })),
    Effect.timeoutOrElse({
      duration: "10 minutes",
      orElse: () => Effect.fail(new VmProveTurnError({ problem: "timed-out" })),
    }),
  );

// The effect worker captures a run's checkpoint after the run settles.
const awaitRunCheckpoint = (client: T3Client, threadId: ThreadId) =>
  client["orchestration.subscribeThread"]({ threadId }).pipe(
    Stream.mapEffect((item) =>
      item.kind === "snapshot"
        ? Effect.succeed(item.projection)
        : client["orchestration.getThreadProjection"]({ threadId }),
    ),
    Stream.map((projection) =>
      projection.checkpoints.find((checkpoint) => checkpoint.runId !== null),
    ),
    Stream.filter((checkpoint) => checkpoint !== undefined),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
    Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.undefined }),
    Effect.catch(() => Effect.undefined),
  );

/** The thread's title once no title generation is pending, or its title at the timeout. */
const awaitSettledTitle = (client: T3Client, threadId: ThreadId) =>
  client["orchestration.subscribeThread"]({ threadId }).pipe(
    Stream.mapEffect((item) =>
      item.kind === "snapshot"
        ? Effect.succeed(item.projection)
        : client["orchestration.getThreadProjection"]({ threadId }),
    ),
    Stream.filter((projection) => projection.thread.titleRegeneration == null),
    Stream.map((projection) => projection.thread.title),
    Stream.runHead,
    Effect.map(Option.getOrUndefined),
    Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.undefined }),
    Effect.catch(() => Effect.undefined),
  );

const blockedNotices = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) =>
    item.type === "system_notice" && item.networkBlocked !== undefined ? [item.networkBlocked] : [],
  );

/** The checkout's own image, the only one its server boots. */
export const findImage = Effect.fn("vmProve.findImage")(function* (input: {
  readonly images: Option.Option<string>;
  readonly home: string;
  readonly temp: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { home, temp } = input;
  const images = Option.getOrElse(input.images, () =>
    path.join(home, HOME_DIRECTORY_NAME, "vm", "images"),
  );
  const image = path.join(
    images,
    path.basename(yield* currentImageDirectory(home).pipe(Effect.provide(Digest.layerWebCrypto))),
  );
  yield* checkImage(image);
  if ((yield* fs.stat(image)).dev !== (yield* fs.stat(temp)).dev) {
    return yield* new VmProveImagesFileSystemError({ images, temp });
  }
  return image;
});

/** Adds to `run` as it goes; the error that ended it early, if one did. */
const prove = Effect.fn("vmProve.prove")(function* (
  options: {
    readonly claudeInstance: string;
    readonly model: string;
    readonly images: Option.Option<string>;
    readonly f10Home: Option.Option<string>;
    readonly server: Option.Option<string>;
    readonly scriptedClaude: Option.Option<number>;
    readonly logs: Option.Option<string>;
  },
  run: Run,
) {
  const { checks } = run;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const packaged = Option.getOrUndefined(Option.map(options.server, (file) => path.resolve(file)));
  const logs = Option.getOrUndefined(options.logs);
  if (logs !== undefined) yield* fs.makeDirectory(logs, { recursive: true });
  const logFile = (name: string) => (logs === undefined ? undefined : path.join(logs, name));
  yield* checkHost();
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-prove-" });
  // A packaged server downloads its own image, which is part of what is proven.
  const image =
    packaged === undefined ? yield* findImage({ images: options.images, home, temp }) : undefined;
  const scripted = Option.isNone(options.scriptedClaude)
    ? undefined
    : yield* startScripted({
        temp,
        port: options.scriptedClaude.value,
        logFile: logFile("scripted-claude.jsonl"),
      });
  const liveBase =
    scripted === undefined
      ? Option.getOrElse(options.f10Home, () => path.join(home, HOME_DIRECTORY_NAME))
      : yield* makeScriptedHome(temp, options.claudeInstance, scripted.apiKey);
  const base = path.join(temp, "base");
  const needles = yield* prepareState({
    base,
    liveBase,
    instanceId: options.claudeInstance,
    model: options.model,
  });
  // Only the checkout's folder, so the server's sweep never sees the others in `images`.
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  if (image !== undefined) {
    yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", path.basename(image)));
  }
  // Claude drives the installed app made spare each run a download.
  const liveDrives = path.join(liveBase, "vm", "claude");
  if (yield* fs.exists(liveDrives)) {
    yield* fs.copy(liveDrives, path.join(base, "vm", "claude"));
  }
  const fixtures = yield* makeFixtures(path.join(temp, "w"));
  const proofNonce = yield* randomId;
  const proofNeedle = needleFor("PROOF.md content (control)", proofNonce);

  const hostAddresses = [...(yield* yield* HostProcess.Addresses)].filter(
    (address) =>
      !address.startsWith("127.") && address !== "::1" && !address.toLowerCase().startsWith("fe80"),
  );
  const [lanAddress] = hostAddresses.filter((address) => !address.includes(":"));
  const decoy = lanAddress === undefined ? undefined : yield* startLanDecoy(lanAddress);

  // Registered before the server starts, so it runs after the server stopped on every exit.
  yield* Effect.addFinalizer(() => reapVms(base).pipe(Effect.ignore));
  // html_preview's browser, downloaded and checked as the server would, but while the turn runs.
  const browserInstall = yield* makePreviewBrowser({ baseDir: base }).pipe(
    Effect.flatMap((browser) =>
      browser.executable.pipe(
        Effect.retry({ while: (error) => error._tag === "PreviewBrowserInstallingError" }),
        // It answers with a failed install once more before it starts another.
        Effect.retry({ times: 2 }),
      ),
    ),
    Effect.mapError((cause) => new VmProveBrowserError({ cause })),
    Effect.provide(FetchHttpClient.layer),
    Effect.forkScoped,
  );
  const server = yield* startServer({ base, packaged, scripted, logFile: logFile("server.log") });
  // Something must listen where the guest is told to look for the server.
  const serverPort = server.port ?? (yield* startLanDecoy("127.0.0.1")).port;
  const modelSelection = {
    instanceId: ProviderInstanceId.make(options.claudeInstance),
    model: options.model,
    // Haiku can think for 10 s about a branch name. Ignored by models without the option.
    options: [{ id: "thinking", value: false }],
  };
  const started = yield* Effect.scoped(
    Effect.gen(function* () {
      const client = yield* connectClient(
        server,
        server
          .cli(["auth", "session", "issue", "--token-only", "--label", "vm-prove"])
          .pipe(
            Effect.flatMap((result) =>
              result.exitCode === 0
                ? Effect.succeed(result.stdout.trim())
                : Effect.fail(
                    new VmProveServerError({ problem: "session-token", cause: result.stderr }),
                  ),
            ),
          ),
      );
      const config = yield* client["server.getConfig"]({});
      if (config.vmAvailability?.available !== true) {
        return yield* new VmProveVmUnavailableError({ reason: config.vmAvailability?.reason });
      }
      const createProject = Effect.fn("vmProve.createProject")(function* (
        title: string,
        workspaceRoot: string,
      ) {
        const projectId = ProjectId.make(yield* randomId);
        yield* client["projects.mutate"]({
          type: "project.create",
          commandId: CommandId.make(yield* randomId),
          projectId,
          title,
          workspaceRoot,
        });
        return projectId;
      });
      const projectId = yield* createProject("vm-prove", fixtures.project);
      const networkCredential = `t3-vm-prove-credential-${yield* randomId}`;
      yield* createProject("vm-prove other project", fixtures.other);
      yield* client["server.updateSettings"]({
        patch: {
          projectSettingsOverrides: {
            [projectId]: {
              // The default, static, names a branch without a model.
              branchNamingMode: "semantic",
              vmNetworkAllowlist: [
                ALLOWED_HOST,
                CREDENTIAL_HOST,
                GIVEN_HOST,
                { host: DOWNLOAD_HOST, registry: VM_NPM_REGISTRY },
              ],
              vmNetworkCredentials: {
                [CREDENTIAL_HOST]: { scheme: "bearer", value: networkCredential },
              },
            },
          },
        },
      });

      const threadId = ThreadId.make(yield* randomId);
      yield* client["orchestration.launchThread"]({
        commandId: CommandId.make(yield* randomId),
        threadId,
        projectId,
        title: "vm:prove",
        // Its title and branch name run in its VM, from the thread's own model.
        generateTitle: true,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
        initialMessage: { text: launchPrompt(proofNonce), attachments: [] },
      });
      yield* Console.log(`Launched VM thread ${threadId}; waiting for its Claude turn...`);
      yield* awaitSettledRun(client, threadId);
      const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
      const branch = projection.thread.branch ?? "";
      const ref = (repo: string, name: string) =>
        fixtures
          .git(repo, ["rev-parse", "--verify", "-q", name])
          .pipe(Effect.orElseSucceed(() => ""));
      const landed =
        branch === "" ? "" : yield* ref(fixtures.project, `refs/remotes/origin/${branch}`);
      const pushed = branch === "" ? "" : yield* ref(fixtures.origin, `refs/heads/${branch}`);
      const proof =
        landed === ""
          ? ""
          : yield* fixtures
              .git(fixtures.project, ["show", `${landed}:PROOF.md`])
              .pipe(Effect.orElseSucceed(() => ""));
      const runs = projection.runs.map((run) => run.status);
      const errors = projection.turnItems.flatMap((item) =>
        item.type === "error" ? [`${item.failure.class}: ${item.failure.message}`] : [],
      );
      if (!runs.includes("completed")) {
        const vm = yield* client.subscribeVmState({ threadId }).pipe(
          // The title and branch name start a VM that failed again.
          Stream.filter((state) => state?.status !== "starting" && state?.status !== "stopping"),
          Stream.runHead,
          Effect.timeoutOption("10 seconds"),
          Effect.map((state) => Option.getOrUndefined(Option.flatten(state))),
        );
        if (vm?.status === "stopped" && !vm.hibernated && vm.failure?.stage !== "exited") {
          return yield* new VmProveNoVmError({
            reason: vm.failure?.message ?? (errors.join("; ") || "nothing says why"),
          });
        }
      }
      run.probing = true;
      const turnCheckpoint = yield* awaitRunCheckpoint(client, threadId);
      const title = (yield* awaitSettledTitle(client, threadId)) ?? projection.thread.title;
      const hostCheckpointRefs = yield* fixtures
        .git(fixtures.project, [
          "for-each-ref",
          "--format=%(refname)",
          "--exclude=refs/t3/vm",
          "--exclude=refs/t3/mirror",
          "--exclude=refs/t3/remote-head",
          "refs/t3",
        ])
        .pipe(Effect.orElseSucceed(() => "(unreadable)"));
      checks.push(
        check(
          "0 happy path",
          "The thread runs in a VM",
          projection.thread.isolation === "vm",
          `isolation: ${projection.thread.isolation ?? "host"}`,
        ),
        check(
          "0 happy path",
          "The Claude turn completed",
          runs.length > 0 && runs.every((status) => status === "completed"),
          [
            `runs: ${runs.join(", ")}; model ${options.model} on ${options.claudeInstance}`,
            ...errors,
            // A model that refuses or skips the commands fails the checks below; its reply says why.
            `reply: ${projection.turnItems.findLast((item) => item.type === "assistant_message")?.text.slice(0, 300) ?? "(none)"}`,
          ].join("; "),
        ),
        check(
          "0 happy path",
          "The thread's title was generated in its VM",
          title !== "vm:prove",
          [`title: ${title}`, ...server.textGenerationLog()].join(" / "),
        ),
        check(
          "0 happy path",
          "The thread's branch was named in its VM",
          branch !== "" && !isTemporaryWorktreeBranch(branch),
          [`branch: ${branch || "(none)"}`, ...server.textGenerationLog()].join(" / "),
        ),
        check(
          "0 happy path",
          "The agent's commit is what the project has of origin, on no branch of the user's",
          proof.trim() === proofNonce &&
            (yield* ref(fixtures.project, `refs/heads/${branch}`)) === "",
          `${branch || "(no branch)"} at ${landed.slice(0, 10) || "(missing)"}; PROOF.md ${proof.trim() === proofNonce ? "matches" : "does not match"}`,
        ),
        check(
          "0 happy path",
          "The push was forwarded to the bare origin",
          pushed !== "" && pushed === landed,
          `origin ${branch || "(no branch)"} at ${pushed.slice(0, 10) || "(missing)"}`,
        ),
        check(
          "0 happy path",
          "The turn's checkpoint was taken in the guest, never in the project folder",
          turnCheckpoint?.status === "ready" &&
            turnCheckpoint.files.some((file) => file.path === "PROOF.md") &&
            hostCheckpointRefs.trim() === "",
          `checkpoint ${turnCheckpoint?.status ?? "(none)"} with ${turnCheckpoint?.files.map((file) => file.path).join(", ") || "no files"}; project folder checkpoint refs: ${hostCheckpointRefs.trim() || "none"}`,
        ),
      );
      const setupMarks = { first: "", second: "(no second VM)" };
      const secondAccess = {
        narrowed: "(not asked)",
        kept: false,
        reset: "(not asked)",
        open: "(not asked)",
        closed: "(not asked)",
      };
      const oneVm = {
        file: "(not asked)",
        push: "(not asked)",
        own: "(not asked)",
        outside: "(not asked)",
        unknown: "(not asked)",
        kept: "(not asked)",
        narrowed: "(not asked)",
        directory: "",
        gone: false,
      };
      const readSetupMark = (terminal: GuestTerminal) =>
        terminal
          .shell(
            `cat ${SETUP_MARK}; echo; cat ~/.cache/vm-prove; cd /workspace; cat named/*; git status --porcelain named; ls -1d .git`,
            "what the setup left",
          )
          .pipe(
            Effect.map((mark) => mark.trim().split(/\r?\n/u).join("; ")),
            Effect.orElseSucceed(() => "(unreadable)"),
          );
      // Its branch, the files it had, its cache, then the checkout's own files as they were.
      const setupMarkOf = (branch: string) =>
        `${branch}; ./named ./named/input ; filled; ${branch}; .git`;
      const twoVms = {
        base,
        // A terminal is use: the VM wakes if it hibernated after the turn, and stays up.
        // Closed after, so the probes' own terminal starts a fresh shell.
        holdFirst: openTerminal(client, threadId, fixtures.project).pipe(
          Effect.tap((held) => Effect.addFinalizer(() => held.close.pipe(Effect.ignore))),
          Effect.flatMap(readSetupMark),
          Effect.map((mark) => {
            setupMarks.first = mark;
          }),
        ),
        // No turn: its terminal boots the VM. Delete VM frees its slot and keeps its idle
        // timeouts out of the hibernation probe.
        secondVm: Effect.gen(function* () {
          const secondId = ThreadId.make(yield* randomId);
          yield* client["orchestration.launchThread"]({
            commandId: CommandId.make(yield* randomId),
            threadId: secondId,
            projectId,
            title: "vm:prove second VM",
            generateTitle: false,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef: `origin/${SETUP_BRANCH}`,
              isolation: "vm",
            },
            vmAccess: { network: { [ALLOWED_HOST]: false } },
          });
          const memberId = ThreadId.make(yield* randomId);
          const vmDirectories = readVmRecords(base).pipe(
            Effect.map((records) => records.map((record) => record.directory)),
          );
          const others = yield* vmDirectories;
          const deleteThread = Effect.fnUntraced(function* (id: ThreadId) {
            yield* client["orchestration.dispatchCommand"]({
              type: "thread.delete",
              commandId: CommandId.make(yield* randomId),
              threadId: id,
            });
          });
          // With the last thread in it goes the VM, though the one it was made for went before.
          yield* Effect.addFinalizer(() =>
            Effect.gen(function* () {
              yield* deleteThread(secondId).pipe(Effect.ignore);
              yield* deleteThread(memberId).pipe(Effect.ignore);
              if (oneVm.directory === "") return;
              for (let tries = 0; tries < 50 && !oneVm.gone; tries++) {
                yield* Effect.sleep("200 millis");
                oneVm.gone = !(yield* fs.exists(oneVm.directory));
              }
            }).pipe(Effect.ignore),
          );
          // What the server did with its VM, for when its terminal never answers.
          const states: Array<string> = [];
          yield* client.subscribeVmState({ threadId: secondId }).pipe(
            Stream.runForEach((state) =>
              Effect.sync(() => {
                const label = [
                  state.status,
                  state.waitingFor === undefined ? "" : `waiting for ${state.waitingFor}`,
                  state.failure === undefined
                    ? ""
                    : `${state.failure.stage} failure: ${state.failure.message}`,
                ]
                  .filter((part) => part !== "")
                  .join(" ");
                if (states.at(-1) !== label) states.push(label);
              }),
            ),
            Effect.ignore,
            Effect.forkScoped,
          );
          const isolated = yield* client["orchestration.subscribeThread"]({
            threadId: secondId,
          }).pipe(
            Stream.mapEffect((item) =>
              item.kind === "snapshot"
                ? Effect.succeed(item.projection)
                : client["orchestration.getThreadProjection"]({ threadId: secondId }),
            ),
            // A VM thread is one from its creation; its branch, which the guest clones and
            // without which its terminal can't start, comes once the launch made it.
            Stream.filter(
              (projection) =>
                projection.thread.isolation === "vm" && projection.thread.branch !== null,
            ),
            Stream.runHead,
            Effect.timeoutOption("2 minutes"),
            Effect.map(Option.flatten),
          );
          const secondTerminal = yield* openTerminal(client, secondId, fixtures.project).pipe(
            Effect.mapError((error) => ({
              message: [
                error.message,
                Option.match(isolated, {
                  onNone: () => "the thread never became a VM thread with a branch",
                  onSome: (projection) => `VM thread on ${projection.thread.branch}`,
                }),
                `VM states: ${states.join(" → ") || "none"}`,
                `server log: ${server
                  .recentLog(12)
                  .map((line) => line.slice(0, 300))
                  .join(" / ")}`,
              ].join("; "),
            })),
          );
          yield* Effect.addFinalizer(() => secondTerminal.close.pipe(Effect.ignore));
          setupMarks.second = yield* readSetupMark(secondTerminal);
          const connectStatus = (what: string) =>
            secondTerminal.shell(
              `curl -s -o /dev/null --max-time 20 -w '%{http_connect}\\n' https://${ALLOWED_HOST}/ || true`,
              what,
            );
          const own = yield* encodeJson({
            vmNetworkAllowlist: [ALLOWED_HOST],
            vmAccess: { network: { [ALLOWED_HOST]: true } },
          });
          yield* secondTerminal.shell(
            `printf %s '${own}' > /workspace/t3.json`,
            "a t3.json that asks for more",
          );
          secondAccess.narrowed = (yield* connectStatus("the host this thread turned off")).trim();
          const { network } = yield* client["threads.getVmAccess"]({ threadId: secondId });
          secondAccess.kept = network.some(({ entry, on }) => entry === ALLOWED_HOST && !on);
          yield* client["threads.updateVmAccess"]({ threadId: secondId, change: { reset: true } });
          secondAccess.reset = (yield* connectStatus("the host, on again")).trim();
          // A plain tunnel and an intercepted one, each writing its status and then its end.
          const tunnels = `cat /tmp/tunnel-* | tr -d '\\r' | tr '\\n' ' '`;
          const holdTunnel = (host: string) =>
            `(bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128; printf "CONNECT ${host}:443 HTTP/1.1\\r\\nHost: ${host}\\r\\n\\r\\n" >&3; read -r _ status _ <&3; echo $status; cat <&3 >/dev/null; echo closed' > /tmp/tunnel-${host} 2>&1 &)`;
          secondAccess.open = (yield* secondTerminal.shell(
            `${holdTunnel(ALLOWED_HOST)}; ${holdTunnel(CREDENTIAL_HOST)}; for i in $(seq 100); do [ "$(cat /tmp/tunnel-* | wc -l)" -ge 2 ] && break; sleep 0.1; done; ${tunnels}`,
            "two open tunnels",
          )).trim();
          yield* client["threads.updateVmAccess"]({
            threadId: secondId,
            change: {
              network: { [ALLOWED_HOST]: {}, [CREDENTIAL_HOST]: false },
            },
          });
          secondAccess.closed = (yield* secondTerminal.shell(
            `for i in $(seq 30); do [ "$(cat /tmp/tunnel-* | grep -c closed)" = 2 ] && break; sleep 0.1; done; ${tunnels}`,
            "the tunnels to hosts with less access",
          )).trim();

          // A second thread in that VM. Only the server puts one there, and nothing asks it to
          // yet, so this writes it in the throwaway server's own database.
          const second = yield* client["orchestration.getThreadProjection"]({
            threadId: secondId,
          });
          yield* secondTerminal.shell("echo shared > /workspace/member.txt", "a file to share");
          yield* client["orchestration.launchThread"]({
            commandId: CommandId.make(yield* randomId),
            threadId: memberId,
            projectId,
            title: "vm:prove second thread of a VM",
            generateTitle: false,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            workspaceStrategy: {
              type: "worktree",
              baseRef: `origin/${SETUP_BRANCH}`,
              isolation: "vm",
            },
          });
          yield* client["orchestration.subscribeThread"]({ threadId: memberId }).pipe(
            Stream.mapEffect(() =>
              client["orchestration.getThreadProjection"]({ threadId: memberId }),
            ),
            Stream.filter(({ thread }) => thread.isolation === "vm" && thread.branch !== null),
            Stream.runHead,
            Effect.timeout("1 minute"),
          );
          yield* Effect.sync(() => {
            const db = new NodeSqlite.DatabaseSync(path.join(base, "userdata", "statev2.sqlite"));
            try {
              db.exec("PRAGMA busy_timeout = 5000");
              db.prepare(
                `UPDATE orchestration_v2_projection_threads
                 SET payload_json = json_set(payload_json, '$.vmId', ?, '$.branch', ?)
                 WHERE thread_id = ?`,
              ).run(secondId, second.thread.branch, memberId);
            } finally {
              db.close();
            }
          });
          const before = yield* vmDirectories;
          oneVm.directory = before.find((entry) => !others.includes(entry)) ?? "";
          const member = yield* openTerminal(client, memberId, fixtures.project);
          yield* Effect.addFinalizer(() => member.close.pipe(Effect.ignore));
          const status = (what: string, options = "") =>
            member
              .shell(
                `curl -s -o /dev/null --max-time 20 ${options} -w '%{http_connect}\\n' https://${ALLOWED_HOST}/ || true`,
                what,
              )
              .pipe(Effect.map((text) => text.trim()));
          const claiming = (id: string) => `-x http://${id}:t3@127.0.0.1:3128`;
          yield* client["threads.updateVmAccess"]({
            threadId: memberId,
            change: { network: { [ALLOWED_HOST]: null } },
          });
          oneVm.own = yield* status("the host, on through the other thread");
          // Its own VM may reach the host, so only the claim is refused.
          oneVm.outside = yield* status("a claim to be another VM's thread", claiming(threadId));
          oneVm.unknown = yield* status("a claim to be no thread", claiming("nobody"));
          oneVm.push = (yield* member.shell(
            "cd /workspace && git add member.txt && git -c user.name=t -c user.email=t@example.invalid commit -qm member && git push -q origin HEAD && echo pushed",
            "a push of the VM's other thread",
          )).trim();
          yield* client["threads.updateVmAccess"]({
            threadId: memberId,
            change: { network: { [ALLOWED_HOST]: false } },
          });
          yield* deleteThread(secondId);
          // Its cleanup, which leaves the VM alone, ends with nothing to wait for.
          yield* Effect.sleep("2 seconds");
          oneVm.file = (yield* member.shell(
            "cat /workspace/member.txt",
            "a file in the VM, after the thread it was made for was deleted",
          )).trim();
          oneVm.narrowed = yield* status("the host, still off");
          const after = yield* vmDirectories;
          oneVm.kept =
            after.toSorted().join() === before.toSorted().join()
              ? "one VM"
              : `${before.length} VMs before, ${after.length} after`;
        }),
      };
      // Only an isolated VM gets a second one, so on other hosts what needs it is missing.
      checks.push(...(yield* proveIsolated(twoVms)));
      if (setupMarks.first !== "") {
        checks.push(
          check(
            "11 setup",
            "A setup sees only the files it copies, without a repository, and changes none in the checkout; a branch with other files gets its own",
            setupMarks.first === setupMarkOf("main") &&
              setupMarks.second === setupMarkOf(SETUP_BRANCH),
            `in the VM of a branch from main: ${setupMarks.first}; from ${SETUP_BRANCH}: ${setupMarks.second}`,
          ),
          // The first thread reaches the same host in probe 3.
          check(
            "3 allowlist",
            `A host another thread turned off is refused in its VM, whatever its guest writes in t3.json`,
            secondAccess.narrowed === "403" && secondAccess.kept,
            `CONNECT ${ALLOWED_HOST}:443: ${secondAccess.narrowed}; still off for the thread: ${secondAccess.kept}`,
          ),
          check(
            "3 allowlist",
            "Turning it on again reaches the running VM",
            // 502: allowed, but this host has no network to reach it.
            secondAccess.reset === "200" || secondAccess.reset === "502",
            `CONNECT ${ALLOWED_HOST}:443: ${secondAccess.reset}`,
          ),
          secondAccess.reset === "502"
            ? skipped(
                "3 allowlist",
                "Turning a host off, or to download only, closes the tunnels open to it",
                `the host has no network to reach ${ALLOWED_HOST}`,
              )
            : check(
                "3 allowlist",
                "Turning a host off, or to download only, closes the tunnels open to it",
                secondAccess.open === "200 200" && secondAccess.closed === "200 closed 200 closed",
                `${ALLOWED_HOST} and ${CREDENTIAL_HOST}: ${secondAccess.open}; within 3 s: ${secondAccess.closed}`,
              ),
        );
      }
      if (setupMarks.first !== "") {
        const P = "12 several threads";
        checks.push(
          check(
            P,
            "A second thread works in the VM of another, and pushes",
            oneVm.push === "pushed" && oneVm.kept === "one VM",
            `push: ${oneVm.push || "(refused)"}; ${oneVm.kept}`,
          ),
          check(
            P,
            "A request that claims a thread outside its VM is refused",
            (oneVm.own === "200" || oneVm.own === "502") &&
              oneVm.outside === "403" &&
              oneVm.unknown === "403",
            `CONNECT ${ALLOWED_HOST}:443 as itself: ${oneVm.own}; as another VM's thread: ${oneVm.outside}; as nobody: ${oneVm.unknown}`,
          ),
          check(
            P,
            "The VM and what it may not reach outlive the thread it was made for",
            oneVm.file === "shared" && oneVm.narrowed === "403",
            `its file: ${oneVm.file || "(missing)"}; CONNECT ${ALLOWED_HOST}:443, turned off before: ${oneVm.narrowed}`,
          ),
          check(
            P,
            "The VM goes with its last thread",
            oneVm.directory !== "" && oneVm.gone,
            `${oneVm.directory || "(its folder was not found)"}: ${oneVm.gone ? "gone" : "still there"}`,
          ),
        );
      }
      yield* Console.log("Turn finished; probing from the guest through the VM terminal...");

      const terminal = yield* openTerminal(client, threadId, fixtures.project);
      const probeFolder = path.join(
        path.dirname(yield* path.fromFileUrl(new URL(import.meta.url))),
        "vm-prove",
      );
      const probeSource = yield* fs.readFileString(path.join(probeFolder, "guest-probe.ts"));
      const uploaded = yield* terminal.upload(GUEST_PROBE_PATH, probeSource);
      if (uploaded !== sha256(probeSource)) {
        return yield* new VmProveUploadError({});
      }
      yield* Fiber.join(browserInstall);
      // MCP first, while the turn's Claude session is surely awake.
      checks.push(...(yield* proveMcp(terminal, base)));
      checks.push(
        ...(yield* proveThreadReads(client, terminal, { threadId, projectId, modelSelection })),
      );
      checks.push(
        ...(yield* proveHostFiles(terminal, {
          hostPaths: [
            home,
            path.join(home, ".claude"),
            liveBase,
            path.join(liveBase, "userdata"),
            temp,
            fixtures.project,
            fixtures.decoySecret,
            fixtures.other,
          ],
        })),
      );
      checks.push(
        ...(yield* proveNetwork(terminal, {
          hostAddresses,
          serverPort,
          decoy,
        })),
      );
      checks.push(...(yield* proveAllowlist(terminal, blockedNotices(projection))));
      checks.push(...(yield* proveDownloadOnly(client, threadId, terminal)));
      checks.push(
        ...(yield* provePreviews({
          client,
          projectId,
          modelSelection,
          cwd: fixtures.project,
          base,
          serverPort,
          lan: decoy,
          source: yield* fs.readFileString(path.join(probeFolder, "hostile-page.ts")),
          checks,
        })),
      );
      checks.push(
        ...(yield* Effect.scoped(
          proveFolder({
            client,
            projectId: yield* createProject("vm-prove folder", fixtures.folder.project),
            modelSelection,
            ...fixtures.folder,
            git: fixtures.git,
          }),
        )),
      );
      checks.push(
        ...(yield* proveCredentials(terminal, {
          secrets: [...needles, secretFor("network credential", networkCredential)],
          canaries: [
            needleFor("decoy secret", fixtures.decoyCanary),
            needleFor("other project", fixtures.otherCanary),
            // The project layer is built on the host from this repository.
            needleFor("host project path", fixtures.project),
          ],
          control: proofNeedle,
        })),
      );
      checks.push(
        ...(yield* provePush(terminal, {
          threadId,
          branch,
          unpushed: fixtures.unpushed,
          ref: (repository, name) => ref(fixtures[repository], name),
          maintenanceRan: fs.exists(
            path.join(fixtures.project, ".git", "objects", "maintenance.lock"),
          ),
          moveOnOrigin: Effect.gen(function* () {
            const commit = yield* fixtures.git(fixtures.origin, [
              "commit-tree",
              "main^{tree}",
              "-m",
              "Someone else's",
            ]);
            yield* fixtures.git(fixtures.origin, [
              "update-ref",
              `refs/heads/${PUSHED_BRANCH}`,
              commit,
            ]);
            return commit;
          }),
        })),
      );
      yield* Console.log("Asking for a credential from the VM...");
      const issuerOf = terminal
        .shell(
          `curl -sS -o /dev/null -w 'status %{http_code}\\n' -v https://${GIVEN_HOST}/ 2>&1 | grep -E '^status |issuer:'`,
          `curl to ${GIVEN_HOST}`,
        )
        .pipe(Effect.map((output) => output.trim().replaceAll("\n", "; ")));
      const issuerBefore = yield* issuerOf;
      const givenSecret = `t3-vm-prove-given-${yield* randomId}`;
      const askId = yield* randomId;
      yield* client["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        commandId: CommandId.make(askId),
        threadId,
        messageId: MessageId.make(askId),
        text: credentialPrompt,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      const card = yield* answerCredentialRequest(client, threadId, givenSecret);
      const asked = yield* awaitSettledRun(client, threadId, projection.runs.length + 1);
      const issuerAfter = yield* issuerOf;
      const given = secretFor("given credential", givenSecret).needle;
      const inGuest = (yield* terminal.probe("search", {
        roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, VM_GUEST_USER_CONFIG, "/tmp", "/dev/shm"],
        needles: [given],
      })).hits[given.label]?.count;
      const env = yield* HostProcess.Environment;
      const holding = (yield* exec("grep", ["-rlaF", "--exclude-dir=vm", givenSecret, base], {
        env: { PATH: env.PATH },
      })).stdout
        .trim()
        .split("\n")
        .map((file) => path.relative(base, file));
      const intercepted = (issuer: string) => PROXY_CA.test(issuer);
      checks.push(
        check(
          "4 credentials",
          "A credential the user gives an agent that asks is sent to its host alone, and no guest file, event or log has it",
          card?.vmCredential?.host === GIVEN_HOST &&
            !intercepted(issuerBefore) &&
            intercepted(issuerAfter) &&
            inGuest === 0 &&
            holding.length === 1 &&
            holding[0]!.startsWith("userdata/secrets/vm-given-"),
          `asked for: ${card === undefined ? "nothing" : toJson(card.vmCredential)}; reply: ${asked.runs.at(-1)?.status}; before: ${issuerBefore}; after: ${issuerAfter}; in the guest ${inGuest}x; on the host in: ${holding.join(", ")}`,
        ),
      );
      yield* Console.log("Delegating two tasks within the VM, and one to a new VM...");
      const lastPushed = yield* ref(fixtures.origin, `refs/heads/${branch}`);
      const unpushed = (yield* terminal.shell(
        `cd /workspace && git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m unpushed && echo uncommitted > ${UNCOMMITTED_FILE} && git rev-parse HEAD`,
        "a commit that is not pushed and a file that is not committed",
      )).trim();
      yield* client["threads.updateVmAccess"]({
        threadId,
        change: { network: { [COPIED_HOST]: true } },
      });
      const delegateId = yield* randomId;
      yield* client["orchestration.dispatchCommand"]({
        type: "message.dispatch",
        commandId: CommandId.make(delegateId),
        threadId,
        messageId: MessageId.make(delegateId),
        text: delegatePrompt,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
        dispatchMode: { type: "start_immediately" },
      });
      const delegating = yield* awaitSettledRun(client, threadId, asked.runs.length + 1);
      const tasks = yield* Effect.forEach(
        delegating.subagents.filter(({ origin }) => origin === "app_owned"),
        Effect.fnUntraced(function* (task) {
          if (task.childThreadId === null) return { task, child: undefined, onOrigin: "" };
          const { thread: child } = yield* client["orchestration.getThreadProjection"]({
            threadId: task.childThreadId,
          });
          return {
            task,
            child,
            onOrigin: yield* ref(fixtures.origin, `refs/heads/${child.branch}`),
          };
        }),
      );
      const inNewVm = tasks.find(({ child }) => child !== undefined && child.vmId === undefined);
      const inVm = tasks.filter((task) => task !== inNewVm);
      const shared = inVm.find(({ child }) => child?.vmWorktreePath === undefined);
      const separate = inVm.find(({ child }) => child?.vmWorktreePath !== undefined);
      const folders = (yield* terminal.shell(
        "cat /tmp/delegated-shared /tmp/delegated-worktree 2>&1",
        "where the delegated tasks worked",
      ))
        .trim()
        .split("\n");
      checks.push(
        check(
          "13 delegation",
          "Two tasks run at once in the thread's VM: one in its folder, one in a worktree that pushes its own branch",
          inVm.length === 2 &&
            inVm.every(
              ({ task, child }) =>
                task.status === "completed" && child?.vmId === VmId.make(threadId),
            ) &&
            shared?.child?.branch === branch &&
            separate?.child?.branch !== branch &&
            (separate?.onOrigin ?? "") !== "" &&
            folders.join() === `/workspace,${separate?.child?.vmWorktreePath}`,
          `${inVm.map(({ task, child, onOrigin }) => `${task.status} on ${child?.branch ?? "(no branch)"}${onOrigin === "" ? "" : `, at ${onOrigin.slice(0, 7)} on the remote`}`).join("; ") || "no task"}; folders: ${folders.join(", ")}`,
        ),
      );
      const newVm = {
        start: "",
        left: "",
        remote: "",
        claim: "",
        access: "",
        copied: false,
        given: "",
        kept: true,
      };
      if (inNewVm?.child !== undefined) {
        const { id, branch: childBranch } = inNewVm.child;
        const accessOf = (of: ThreadId) =>
          client["threads.getVmAccess"]({ threadId: of }).pipe(
            Effect.map(({ shared: _shared, startedVms: _startedVms, ...view }) => view),
          );
        const { given: childGiven, ...access } = yield* accessOf(id);
        const { given: parentGiven, ...parentAccess } = yield* accessOf(threadId);
        newVm.given = [parentGiven, childGiven].map((rows) => rows?.length ?? 0).join(" and ");
        newVm.access = toJson(access) === toJson(parentAccess) ? "the same" : toJson(access);
        newVm.copied = access.network.some(({ entry, on }) => entry === COPIED_HOST && on);
        yield* client["threads.updateVmAccess"]({
          threadId,
          change: { network: { [COPIED_HOST]: false } },
        });
        newVm.kept = (yield* accessOf(id)).network.some(
          ({ entry, on }) => entry === COPIED_HOST && on,
        );
        const [start = "", left = "", claim = ""] = (yield* terminal.shell(
          `cd /workspace && git fetch -q origin '${childBranch}' && git show 'FETCH_HEAD:${DELEGATED_VM_FILE}'; git fetch -q origin 'refs/t3/files/${childBranch}' && git show 'FETCH_HEAD:${LEFT_FILE}'; rm ${UNCOMMITTED_FILE}; curl -s -o /dev/null -w '%{http_connect}\\n' -x 'http://${encodeURIComponent(id)}:t3@127.0.0.1:3128' https://${ALLOWED_HOST}/; git reset -q --soft HEAD^`,
          "the branch and files from the new VM",
        ))
          .trim()
          .split("\n");
        const remote = yield* fixtures.git(fixtures.origin, [
          "for-each-ref",
          "--format=%(refname)",
          "refs/t3",
          "refs/heads/t3-files-*",
        ]);
        Object.assign(newVm, { start, left, claim, remote });
        // The hibernation probe reads the server's idle timeouts, which don't say whose VM they are.
        yield* client["threads.deleteVm"]({ threadId: id });
      }
      checks.push(
        check(
          "13 delegation",
          "A task in a new VM starts from its parent's files, unpushed and uncommitted ones too, and its parent's VM fetches what it pushes and leaves",
          inNewVm?.task.status === "completed" &&
            unpushed !== "" &&
            unpushed !== lastPushed &&
            newVm.start === unpushed &&
            newVm.left === "uncommitted" &&
            newVm.remote === "",
          `${inNewVm?.task.status ?? "no task"}; started from ${newVm.start.slice(0, 7) || "(nothing)"}, unpushed ${unpushed.slice(0, 7)}, last pushed ${lastPushed.slice(0, 7)}; left: ${newVm.left || "(nothing)"}; on the remote: ${newVm.remote || "none"}`,
        ),
        check(
          "13 delegation",
          "A new VM's access is its parent's without a credential given to that VM, and its parent's VM can't claim to be its thread",
          newVm.access === "the same" &&
            newVm.copied &&
            newVm.given === "1 and 0" &&
            newVm.claim === "403",
          `access: ${newVm.access || "(unknown)"}; given credentials: ${newVm.given}; CONNECT as its thread: ${newVm.claim || "(no answer)"}`,
        ),
        check(
          "13 delegation",
          "A host turned off for the parent goes off in the VM made for its task",
          newVm.copied && !newVm.kept,
          `${COPIED_HOST} there: ${newVm.copied ? "on" : "off"} before, ${newVm.kept ? "on" : "off"} after`,
        ),
      );
      checks.push(
        ...(yield* proveHibernation({
          client,
          threadId,
          terminal,
          reopen: openTerminal(client, threadId, fixtures.project),
          idleDecisions: server.idleDecisions,
          nextTurn: Effect.gen(function* () {
            const id = yield* randomId;
            yield* client["orchestration.dispatchCommand"]({
              type: "message.dispatch",
              commandId: CommandId.make(id),
              threadId,
              messageId: MessageId.make(id),
              text: "Reply with the single word: again. Run no tools.",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
              dispatchMode: { type: "start_immediately" },
            });
            const settled = yield* awaitSettledRun(client, threadId, delegating.runs.length + 1);
            return settled.runs.at(-1)?.status ?? "missing";
          }).pipe(Effect.catch((error) => Effect.succeed(`not run (${error._tag})`))),
        })),
      );
      const restore = {
        client,
        base,
        threadId,
        folder: "projects",
        send: Effect.gen(function* () {
          const { runs } = yield* client["orchestration.getThreadProjection"]({ threadId });
          const id = yield* randomId;
          yield* client["orchestration.dispatchCommand"]({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId,
            messageId: MessageId.make(id),
            text: "Reply with the single word: again. Run no tools.",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "start_immediately" },
          });
          const next = Math.max(0, ...runs.map(({ ordinal }) => ordinal)) + 1;
          const settled = yield* awaitSettledRun(client, threadId, next);
          return {
            status: settled.runs.at(-1)?.status ?? "missing",
            error:
              settled.turnItems
                .flatMap((item) => (item.type === "error" ? [item.failure.message] : []))
                .at(-1) ?? "",
          };
        }),
      };
      const shell = (command: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const opened = yield* openTerminal(client, threadId, fixtures.project);
            return yield* opened
              .shell(command, "the thread's Claude or its history")
              .pipe(Effect.ensuring(opened.close.pipe(Effect.ignore)));
          }),
        );
      const claudeAndSessions = `echo $(${CLAUDE_PIDS}) $(ls ~/.claude/projects/*/*.jsonl | wc -l)`;
      const killed = (yield* shell(`${claudeAndSessions}; ${killSlowly(`$(${CLAUDE_PIDS})`)}`))
        .trim()
        .replace("\n", ", ");
      const [waited, afterKill] = yield* Effect.timed(restore.send);
      const replaced = (yield* shell(claudeAndSessions)).trim();
      checks.push(
        check(
          "8 hibernation",
          "A Claude that has just ended is replaced at the next message, in the same session",
          afterKill.status === "completed" &&
            Duration.toSeconds(waited) < HOLD_SECONDS / 2 &&
            /^\d+ \d+, killed$/u.test(killed) &&
            /^\d+ \d+$/u.test(replaced) &&
            replaced.split(" ")[0] !== killed.split(" ")[0] &&
            replaced.split(" ")[1] === killed.split(/[ ,]/u)[1],
          `Claude's pid and the number of sessions: ${killed}, then ${replaced}; the next message: ${afterKill.status} ${afterKill.error} (${Math.round(Duration.toSeconds(waited))} s)`,
        ),
      );
      const cut = yield* cutRestore(restore);
      const { healthy, full } = yield* fullDisk({
        ...restore,
        guestFolder: ".claude/projects",
        shell,
      });
      checks.push(
        check(
          "16 history",
          "A VM killed while it gets its history back gets all of it at the next message, and the host's copy stays whole",
          cut.ok,
          cut.detail,
        ),
        check(
          "16 history",
          "A VM with a newer history than the host's copy goes on without a restore, also when that wouldn't fit",
          healthy.ok,
          healthy.detail,
        ),
        check(
          "16 history",
          "A VM too full for its history says so, opens a terminal, and goes on once there is room",
          full.ok,
          full.detail,
        ),
      );
    }),
  ).pipe(
    Effect.as(undefined),
    // Whatever stopped the run, the checks so far still print.
    Effect.catch((error) => Effect.succeed(error)),
  );

  // The server stops its VMs on SIGTERM; nothing it started may outlive it.
  const records = yield* readVmRecords(base);
  const stopping = yield* Clock.currentTimeMillis;
  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  const stopped = yield* Clock.currentTimeMillis;
  const units = yield* SystemdUnits.SystemdUnits;
  const survivors = (yield* Effect.forEach(records, (record) =>
    units.read(record.unit).pipe(
      Effect.map((state) => state !== undefined),
      Effect.orElseSucceed(() => true),
    ),
  )).filter(Boolean).length;
  yield* reapVms(base).pipe(Effect.ignore);
  checks.push(...(yield* proveStoppedSlots(base, records)));
  checks.push(
    started !== undefined && records.length === 0
      ? skipped("7 cleanup", "Stopping the server stops its VM", "no VM ran at shutdown")
      : check(
          "7 cleanup",
          "Stopping the server stops its VM",
          records.length > 0 && survivors === 0,
          `${records.length} VM(s) running at shutdown; server and VMs gone ${stopped - stopping} ms after SIGTERM` +
            (survivors === 0
              ? ""
              : `; ${survivors} VM unit(s) survived and were stopped; server log: ${server
                  .recentLog(25)
                  .map((line) => line.slice(0, 300))
                  .join(" / ")}`),
        ),
  );
  return started;
}, Effect.scoped);

export const printTable = (
  checks: ReadonlyArray<{
    readonly probe: string;
    readonly name: string;
    readonly status: CheckStatus;
    readonly detail: string;
  }>,
) => {
  const label: Record<CheckStatus, string> = {
    pass: "PASS",
    fail: "FAIL",
    skip: "SKIP",
    missing: "MISSING",
  };
  const probeWidth = Math.max(...checks.map((row) => row.probe.length), 5);
  const lines = [`${"Probe".padEnd(probeWidth)}  Result   Check`];
  // Grouped by probe number; within a probe, in the order they ran.
  for (const row of checks.toSorted((left, right) => left.probe.localeCompare(right.probe))) {
    lines.push(`${row.probe.padEnd(probeWidth)}  ${label[row.status].padEnd(7)}  ${row.name}`);
    lines.push(`${"".padEnd(probeWidth)}           ${row.detail}`);
  }
  return lines.join("\n");
};

const command = Command.make(
  "vm-prove",
  {
    claudeInstance: Flag.String("claude-instance").pipe(
      Flag.withDescription(
        "Claude provider instance whose login the VM thread uses, copied from the F10 home's userdata.",
      ),
      Flag.withDefault("claudeAgent"),
    ),
    f10Home: Flag.String("f10-home").pipe(
      Flag.withDescription(
        "F10 home to copy the login from; only read (default ~/.f10; the Flatpak's is ~/.var/app/app.f10code.F10Code/data/f10).",
      ),
      Flag.optional,
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("Model for the one real Claude turn."),
      Flag.withDefault("claude-haiku-4-5"),
    ),
    images: Flag.String("images").pipe(
      Flag.withDescription(
        "Images folder holding the checkout's image, as `vp run vm:image --base-dir <dir>` builds it in <dir>/vm/images (default ~/.f10/vm/images).",
      ),
      Flag.optional,
    ),
    server: Flag.String("server").pipe(
      Flag.withDescription(
        "A packaged server's t3 to prove instead of this checkout's source, with its f10-gateway beside it: /usr/lib/f10code-server/t3, or an unpacked archive's. It downloads its own image, so --images isn't used. The checkout must be of the commit it was built from.",
      ),
      Flag.optional,
    ),
    scriptedClaude: Flag.Int("scripted-claude").pipe(
      Flag.withDescription(
        "Answer Claude's requests from a script on this port instead of with a login: 443, with api.anthropic.com as 127.0.0.1 in /etc/hosts. Another port is for a server changed to look for the API there. --f10-home isn't used.",
      ),
      Flag.optional,
    ),
    strict: Flag.Boolean("strict").pipe(
      Flag.withDescription("Fail too when a check was skipped or never ran."),
      Flag.withDefault(false),
    ),
    logs: Flag.String("logs").pipe(
      Flag.withDescription("Folder for the server's log and the scripted API's requests."),
      Flag.optional,
    ),
  },
  Effect.fn("vmProve.command")(function* (options) {
    const run: Run = { checks: [], probing: false };
    const report = (stoppedBy: string | undefined) => {
      const checks = withMissing(run.checks);
      const count = (status: CheckStatus) => checks.filter((row) => row.status === status).length;
      const exitCode = exitCodeOf(checks, {
        strict: options.strict,
        stopped: stoppedBy !== undefined,
        probing: run.probing,
      });
      const result =
        stoppedBy === undefined
          ? `${exitCode === 0 ? "passed" : "FAILED"}${options.strict ? " (--strict)" : ""}`
          : `${run.probing ? "FAILED, stopped while probing" : "could not run"}: ${stoppedBy.replaceAll("\n", " / ")}`;
      const counts = `${count("pass")} checks passed, ${count("fail")} failed, ${count("skip")} skipped, ${count("missing")} missing`;
      return {
        exitCode,
        text: `${run.checks.length === 0 ? "" : `\n${printTable(checks)}\n\n`}vm:prove ${result} (${counts}).`,
      };
    };
    // At once: a caller's timeout may not wait for the cleanup.
    const onTerminate = () => {
      process.stdout.write(`${report("it was told to end (SIGTERM)").text}\n`);
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => process.once("SIGTERM", onTerminate)),
      () => Effect.sync(() => process.off("SIGTERM", onTerminate)),
    );
    const stoppedBy = yield* prove(options, run).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.succeed(Cause.squash(cause)),
      ),
    );
    const { exitCode, text } = report(
      stoppedBy === undefined
        ? undefined
        : stoppedBy instanceof Error
          ? stoppedBy.message
          : String(stoppedBy),
    );
    yield* Console.log(text);
    process.exitCode = exitCode;
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, SystemdUnits.layer]),
    NodeRuntime.runMain,
  );
}
