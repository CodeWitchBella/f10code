/**
 * The part of `vm:prove:acp` for an agent in a login VM: it works in its thread's VM through T3
 * Code's tools alone, and neither VM has anything of the other. `acp-agent.mjs --login` is both the
 * agent that behaves (`Work`) and what a stolen one could try (`Self`, `Run`).
 */
import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  loginVmId,
  shortHash,
  VM_GUEST_HOME,
  VM_GUEST_WORKSPACE,
} from "@t3tools/vm-firecracker/runtime";
import { vmUnitName } from "@t3tools/vm-firecracker/process-records";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";

import {
  awaitSettledRun,
  encodeJson,
  exec,
  type GuestTerminal,
  openTerminal,
  randomId,
  readVmRecords,
  type T3Client,
  VM_PROVE_ECHO_TEXT,
} from "../vm-prove.ts";
import { ECHO_SERVER, LATE_SERVER } from "./codex-parity.ts";
import { needleFor } from "./guest-probe.ts";
import {
  awaitHibernated,
  check,
  errorsOf,
  launchVmThread,
  type ProofRun,
  replyOf,
  send,
  summary,
  uploadFile,
} from "./turns.ts";

export const LOGIN = ProviderInstanceId.make("acp_login");
export const OTHER_LOGIN = ProviderInstanceId.make("acp_login_other");
/** Each allowed on one side only. */
export const LOGIN_HOST = "example.org";
export const THREAD_HOST = "example.com";

const P = "17 login VM";
const BOOT_ID = "/proc/sys/kernel/random/boot_id";
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const INITIALIZE = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"x","version":"1"}}}`;
/** The answer to a request with the token in `$T`. */
const ASK_WITH_TOKEN = `ask() { curl -s -o /dev/null -w '%{http_code} ' -H "Authorization: Bearer $T" -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' -d '${INITIALIZE}' "http://mcp.t3.internal/$1"; }`;
const reversed = (text: string) => [...text].toReversed().join("");
/** Tokens are given reversed, so that looking for one finds only what T3 Code let out. */
const tokenFrom = (nekot: string) => `T=$(printf %s ${nekot} | rev)`;
const tunnel = (host: string) =>
  `curl -s -o /dev/null --max-time 20 -w '%{http_connect} ' https://${host}/`;

type ToolCall = readonly [tool: string, input: Readonly<Record<string, unknown>>];

const completed = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.at(-1)?.status === "completed";
const said = (projection: OrchestrationV2ThreadProjection) => {
  const [, output = "", prompt, session, process] =
    /^done: (.*) \(prompt (\d+) of (\S+), process (\d+)\)$/su.exec(replyOf(projection)) ?? [];
  return { output: output.trim(), prompt: Number(prompt), session, process };
};
const lastItems = ({ runs, turnItems }: OrchestrationV2ThreadProjection) =>
  turnItems.filter(({ runId }) => runId === runs.at(-1)?.id);

interface LoginProof {
  readonly client: T3Client;
  readonly projectId: Parameters<typeof launchVmThread>[0]["projectId"];
  readonly run: ProofRun;
  readonly base: string;
  readonly project: string;
}

const makeTurns = ({ client, projectId, run, base, project }: LoginProof) => {
  const turn = (threadId: ThreadId, order: string, attachments?: ReadonlyArray<ChatAttachment>) =>
    send(client, threadId, order, attachments);
  const work = Effect.fnUntraced(function* (
    threadId: ThreadId,
    calls: ReadonlyArray<ToolCall>,
    attachments?: ReadonlyArray<ChatAttachment>,
  ) {
    return yield* turn(threadId, `Work: ${yield* encodeJson(calls)}`, attachments);
  });
  return {
    turn,
    work,
    shell: (threadId: ThreadId, command: string) =>
      Effect.map(work(threadId, [["shell", { command }]]), said),
    self: (threadId: ThreadId, command: string) =>
      Effect.map(turn(threadId, `Self: ${command}`), said),
    launch: (order: string, instanceId = LOGIN) =>
      launchVmThread({ client, projectId }, order, { instanceId, model: "default" }),
    inWorkVm: Effect.fnUntraced(function* <A, E, R>(
      threadId: ThreadId,
      use: (terminal: GuestTerminal) => Effect.Effect<A, E, R>,
    ) {
      const terminal = yield* openTerminal(client, threadId, project);
      return yield* use(terminal).pipe(Effect.ensuring(terminal.close.pipe(Effect.ignore)));
    }, Effect.scoped),
    push: (name: string, ok: boolean, detail: string) =>
      void run.checks.push(check(P, name, ok, detail)),
    /** The running VM of a thread or a login. */
    recordOf: (vmId: VmId) =>
      Effect.map(readVmRecords(base), (records) =>
        records.find(
          ({ unit, stateDir }) => unit === vmUnitName(shortHash(`${stateDir}\0${vmId}`)),
        ),
      ),
  };
};

export const proveLogin = Effect.fn("vmProve.acpLogin")(function* (
  input: LoginProof & {
    readonly origin: string;
    /** The file on the login VMs' drive. */
    readonly marker: string;
    /** In the host's home, environment and settings. */
    readonly canary: string;
    readonly temp: string;
    readonly logs: string;
  },
) {
  const { client, base } = input;
  const { turn, work, shell, self, launch, inWorkVm, push, recordOf } = makeTurns(input);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const units = yield* SystemdUnits.SystemdUnits;
  const { PATH } = yield* HostProcess.Environment;
  const nonce = yield* randomId;
  const loginVm = loginVmId(LOGIN);
  const tokens: Array<string> = [];
  const tokenOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { output } = yield* self(threadId, 'printf %s "$NEKOT"');
    if (!/^[0-9a-f]{64}$/u.test(output)) return yield* Effect.die(`No token: ${output}`);
    tokens.push(reversed(output));
    return output;
  });

  yield* Console.log("Launching threads whose agents run in a login VM...");
  const [first, second] = yield* Effect.forEach(
    [1, 2],
    (number) => launch(`Self: cat ${BOOT_ID}; pwd; ls -A # ${number}`),
    { concurrency: "unbounded" },
  );
  const a = first!.threadId;
  const b = second!.threadId;
  const other = (yield* launch("Self: true", OTHER_LOGIN)).threadId;
  const [loginBoot, folder, ...left] = said(first!.projection).output.split("\n");
  const [secondBoot, secondFolder] = said(second!.projection).output.split("\n");
  const workBoots = yield* Effect.forEach([a, b], (threadId) =>
    inWorkVm(threadId, (terminal) => terminal.shell(`cat ${BOOT_ID}`, "the boot id")),
  );
  push(
    "Two threads of one instance have a process each in one VM, in an empty folder at the project's path",
    loginBoot !== undefined &&
      loginBoot.length === 36 &&
      loginBoot === secondBoot &&
      left.length === 0 &&
      folder === VM_GUEST_WORKSPACE &&
      secondFolder === folder &&
      said(first!.projection).process !== said(second!.projection).process &&
      new Set([loginBoot, ...workBoots.map((boot) => boot.trim())]).size === 3,
    `login VM: ${loginBoot}, ${secondBoot}; work VMs: ${workBoots.map((boot) => boot.trim()).join(", ")}; folders: ${folder}, ${secondFolder}; in it: ${left.join(", ") || "nothing"}; ${errorsOf(first!.projection).join()}`,
  );

  const both = yield* Effect.forEach(
    [a, b],
    (threadId, index) =>
      shell(
        threadId,
        `echo ${nonce}-${index} > /tmp/acp-login; sleep 2; cat /tmp/acp-login ${BOOT_ID}`,
      ),
    { concurrency: "unbounded" },
  );
  push(
    "Both at once, each works in its own thread's VM",
    both.every(({ output }, index) => output === `${nonce}-${index}\n${workBoots[index]!.trim()}`),
    both.map(({ output }) => output.replaceAll("\n", " ")).join(" | "),
  );

  const tools = yield* work(a, [
    ["shell", { command: `mkdir made; echo ${PIXEL} | base64 -d > made/pixel.png; pwd; exit 3` }],
    ["write", { path: "made/new.txt", content: "one\ntwo\n" }],
    ["edit", { path: "made/new.txt", oldString: "two", newString: `${nonce}-three` }],
    ["read", { path: "made/new.txt" }],
    ["read", { path: "made/pixel.png" }],
    ["grep", { pattern: "three", path: "made" }],
    ["glob", { pattern: "made/*.txt" }],
    ["read", { path: "/no/such/file" }],
  ]);
  const seen = yield* inWorkVm(a, (terminal) =>
    terminal.shell(`cat ${VM_GUEST_WORKSPACE}/made/new.txt; ls /tmp/acp-login`, "what was written"),
  );
  const absent = yield* self(
    a,
    `ls /tmp/acp-login ${VM_GUEST_WORKSPACE}/made ./made 2>&1 | grep -c 'No such file'; ls -A ${VM_GUEST_WORKSPACE} | wc -l`,
  );
  push(
    "Commands, files, images and searches work in the thread's VM, and leave nothing in the login VM",
    completed(tools) &&
      said(tools).output.includes(`${VM_GUEST_WORKSPACE}\n\n(exit code 3)`) &&
      said(tools).output.includes(`2: ${nonce}-three`) &&
      said(tools).output.includes(`[image/png ${PIXEL.length}]`) &&
      said(tools).output.includes("/no/such/file doesn't exist.") &&
      seen.includes(`one\n${nonce}-three`) &&
      seen.includes("/tmp/acp-login") &&
      absent.output === "3\n0",
    `${summary(tools)}; in the work VM: ${seen.replaceAll("\n", " ")}; not in the login VM: ${absent.output.replaceAll("\n", ", ")}`,
  );
  const items = lastItems(tools);
  const command = items.find((item) => item.type === "command_execution");
  const changes = items.flatMap((item) => (item.type === "file_change" ? [item] : []));
  const shownPaths = yield* encodeJson(items);
  // On their way to a client they come without their diffs.
  const diffs = yield* Effect.forEach(changes, ({ id: itemId }) =>
    Effect.flatMap(client["orchestration.getTurnItem"]({ threadId: a, itemId }), encodeJson),
  );
  push(
    "Users see them as commands, changes with their diff, reads and searches, with paths of the thread's VM",
    command?.type === "command_execution" &&
      command.input.startsWith("mkdir made") &&
      command.exitCode === 3 &&
      changes.length === 2 &&
      changes.every(({ fileName }) => fileName.endsWith("made/new.txt")) &&
      diffs[0]!.includes("two") &&
      diffs[1]!.includes(`${nonce}-three`) &&
      items.some(({ type }) => type === "file_search") &&
      shownPaths.includes(`${VM_GUEST_WORKSPACE}/made/pixel.png`) &&
      !shownPaths.includes("work_") &&
      !shownPaths.includes(`${VM_GUEST_HOME}/threads`),
    `${items
      .map((item) =>
        item.type === "dynamic_tool"
          ? `${item.toolName} (${item.title})`
          : item.type === "file_change"
            ? `${item.type} ${item.fileName} +${item.additions} -${item.deletions}`
            : item.type,
      )
      .join(", ")}; exit code: ${command?.type === "command_execution" ? command.exitCode : "?"}`,
  );

  const files = [
    yield* uploadFile(
      client,
      input.origin,
      { type: "image", name: "vm-prove.png", mimeType: "image/png" },
      Buffer.from(PIXEL, "base64"),
    ),
    yield* uploadFile(
      client,
      input.origin,
      { type: "file", name: "attached.txt", mimeType: "text/plain" },
      Buffer.from(`${nonce}-attached`),
    ),
  ];
  const guestFolder = `${VM_GUEST_HOME}/.t3/attachments`;
  const attached = yield* work(
    a,
    [["shell", { command: `cat ${guestFolder}/*/attached*.txt` }]],
    files,
  );
  const told = yield* self(
    a,
    `tail -n5 /tmp/acp-received | grep -F 'attached*.txt' | grep -o '"type":"image"\\|${guestFolder}/[^"* ]*attached[^"* ]*txt' | sort -u; ls ${guestFolder} 2>&1`,
  );
  push(
    "An image comes in the message, and a file is copied to the thread's VM and named by its path there",
    said(attached).output === `${nonce}-attached` &&
      told.output.includes('"type":"image"') &&
      told.output.includes(`${guestFolder}/`) &&
      told.output.includes("No such file"),
    `${said(attached).output}; told: ${told.output.replaceAll("\n", " ")}`,
  );

  yield* Console.log("Trying tokens and the network...");
  const nekotA = yield* tokenOf(a);
  const nekotB = yield* tokenOf(b);
  const nekotOther = yield* tokenOf(other);
  const mcp = [
    yield* turn(a, `Call: t3-code send_to_user {"message":"${nonce}-tool"}`),
    yield* turn(a, `Call: mcp_${ECHO_SERVER} echo`),
    yield* turn(a, `Call: mcp_${LATE_SERVER} echo`),
  ].map(replyOf);
  const secondNow = yield* client["orchestration.getThreadProjection"]({ threadId: b });
  push(
    "T3's tools and a server the user opted in answer for the process's own thread, others don't",
    mcp[0]!.includes("done: 200 ") &&
      !mcp[0]!.includes('"isError":true') &&
      !(yield* encodeJson(secondNow)).includes(`${nonce}-tool`) &&
      mcp[1]!.includes(VM_PROVE_ECHO_TEXT) &&
      mcp[2]!.includes(`no server mcp_${LATE_SERVER}`),
    mcp.join("; "),
  );
  const routes = ["work", "mcp", `servers/${ECHO_SERVER}`];
  const askAll = (of: string) => `${of}; ${routes.map((route) => `ask ${route}`).join("; ")}`;
  const asked = yield* self(
    a,
    `${ASK_WITH_TOKEN}; ${[
      askAll('T="$TOKEN"'),
      askAll(tokenFrom(nekotOther)),
      askAll(`T=${"0".repeat(64)}`),
      askAll("T="),
      `T="$TOKEN"; ask servers/${LATE_SERVER}; ask nothing`,
    ].join("; echo; ")}`,
  );
  const [own = "", ...refused] = asked.output.split("\n").map((line) => line.trim());
  const fromWork = yield* inWorkVm(a, (terminal) =>
    terminal.shell(
      `${tokenFrom(nekotA)}; ${ASK_WITH_TOKEN}; ask work; ${tokenFrom(nekotB)}; ask work`,
      "the work tools, asked from a work VM",
    ),
  );
  push(
    "A token opens its thread's tools; one of another login VM, a made-up one or none opens nothing, nor does any in a work VM",
    own.startsWith("200 ") &&
      !own.includes("403") &&
      refused.length === 4 &&
      refused.every((line) => /^(?:403 ?)+$/u.test(line)) &&
      fromWork.trim() === "403 403",
    `its own: ${own}; another login VM's: ${refused[0]}; made up: ${refused[1]}; none: ${refused[2]}; a server that isn't opted in, a path that isn't there: ${refused[3]}; from the work VM: ${fromWork.trim()}`,
  );

  const reach = `${tunnel(LOGIN_HOST)}; ${tunnel(THREAD_HOST)}`;
  const loginReach = yield* self(
    a,
    `${reach}; for h in api codex git ca; do curl -s -o /dev/null -w '%{http_code} ' http://$h.t3.internal/; done; curl -s -o /dev/null -w '%{http_code} ' http://${LOGIN_HOST}/`,
  );
  const workReach = yield* inWorkVm(a, (terminal) => terminal.shell(reach, "the hosts"));
  push(
    "Each VM reaches its own hosts and not the other's, and the login VM no provider or Git route",
    /^200 403 403 403 403 \d+ 403$/u.test(loginReach.output) && workReach.trim() === "403 200",
    `login VM: ${LOGIN_HOST}, ${THREAD_HOST}, api, codex, git, ca, http: ${loginReach.output}; work VM: ${LOGIN_HOST}, ${THREAD_HOST}: ${workReach.trim()}`,
  );

  const environment = yield* self(
    a,
    `tr '\\0' '\\n' < /proc/$PPID/environ | cut -d= -f1 | sort | tr '\\n' ' '; echo; grep -rlaF -e '${input.canary.slice(0, 12)}''${input.canary.slice(12)}' -e '${input.temp.slice(0, 8)}''${input.temp.slice(8)}' ~ /tmp /workspace 2>/dev/null | grep -v /tmp/acp-received | wc -l; grep -c '${input.marker.slice(0, 20)}' ~/.vm-prove-login; echo "$VM_PROVE_LOGIN"; mount | grep -c ' /workspace '; ls /workspace | wc -l`,
  );
  const [names = "", hits, control, variable] = environment.output.split("\n");
  const probeSource = yield* fs.readFileString(
    yield* path.fromFileUrl(new URL("./guest-probe.ts", import.meta.url)),
  );
  // Once more after its reply with the marker.
  yield* shell(a, "env > /tmp/acp-login-env");
  const inWork = yield* inWorkVm(a, (terminal) =>
    Effect.gen(function* () {
      yield* terminal.upload("/tmp/t3-vm-prove.ts", probeSource);
      return yield* terminal.probe("search", {
        roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, "/tmp", "/dev/shm"],
        needles: [
          needleFor("the login VM's marker", input.marker),
          needleFor("its token", reversed(nekotA)),
          needleFor("control", `${nonce}-0`),
        ],
      });
    }),
  );
  const hitCounts = Object.entries(inWork.hits).map(([label, { count }]) => ({ label, count }));
  push(
    "The login VM has nothing of the host, and its file and variable never reach the thread's VM",
    !/VM_PROVE|XDG_RUNTIME|T3CODE_/u.test(names) &&
      names.includes("HTTP_PROXY") &&
      hits === "0" &&
      control === "1" &&
      variable === input.marker &&
      hitCounts.length === 3 &&
      hitCounts.every(({ label, count }) => (label === "control") === count > 0),
    `its environment: ${names}; files with the host's: ${hits}; in the work VM: ${hitCounts.map(({ label, count }) => `${label}: ${count}x`).join(", ")}`,
  );

  yield* Console.log("Asking the app for the login VM...");
  const asThread = ThreadId.make(loginVm);
  const outcome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.as("allowed"),
      Effect.catchCause(() => Effect.succeed("refused")),
      Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.succeed("no answer") }),
    );
  // An idle login VM stops by itself, so a turn runs there until all was tried.
  const waitFor = (file: string) =>
    `for _ in $(seq 600); do [ -e ${file} ] && break; sleep 0.2; done`;
  const held = yield* Effect.forkChild(
    self(b, `cat ${BOOT_ID}; echo > /tmp/acp-held; ${waitFor("/tmp/acp-tried")}; cat ${BOOT_ID}`),
  );
  const heldBoot = (yield* self(a, `${waitFor("/tmp/acp-held")}; cat ${BOOT_ID}`)).output;
  const attempts = {
    terminal: yield* outcome(
      inWorkVm(asThread, (terminal) => terminal.shell(`cat ${BOOT_ID}`, "a login VM's shell")),
    ),
    launch: yield* outcome(
      client["orchestration.launchThread"]({
        commandId: CommandId.make(yield* randomId),
        threadId: asThread,
        projectId: input.projectId,
        title: "vm:prove",
        generateTitle: false,
        modelSelection: { instanceId: LOGIN, model: "default" },
        runtimeMode: "full-access",
        interactionMode: "default",
        workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
        initialMessage: { text: "Self: true", attachments: [] },
      }),
    ),
    turn: yield* awaitSettledRun(client, asThread).pipe(
      Effect.map((projection) => errorsOf(projection).at(-1) ?? "ran"),
    ),
    terminalAgain: yield* outcome(
      inWorkVm(asThread, (terminal) => terminal.shell(`cat ${BOOT_ID}`, "a login VM's shell")),
    ),
    stop: yield* outcome(client["threads.stopVm"]({ threadId: asThread })),
    delete: yield* outcome(client["threads.deleteVm"]({ threadId: asThread })),
  };
  const untouched = yield* self(a, `cat ${BOOT_ID}; echo > /tmp/acp-tried`);
  const heldBoots = (yield* Fiber.join(held)).output;
  const asBefore =
    heldBoot.length === 36 &&
    untouched.output === heldBoot &&
    heldBoots === `${heldBoot}\n${heldBoot}`;
  push(
    "A thread with the login VM's id gets no shell there, and can't stop or delete it",
    attempts.terminal === "refused" &&
      attempts.turn.includes("can't have this id") &&
      attempts.terminalAgain === "refused" &&
      asBefore,
    `${Object.entries(attempts)
      .map(([what, result]) => `${what}: ${result}`)
      .join(
        ", ",
      )}; the VM: ${asBefore ? "as before" : `${heldBoot}, then ${untouched.output}; a turn there: ${heldBoots}`}`,
  );

  yield* Console.log("Sleeping...");
  const { directory: loginDirectory = "" } = (yield* recordOf(loginVm)) ?? {};
  const background = yield* work(a, [
    ["shell", { command: `echo ${nonce}-background; exec sleep 5555`, background: true }],
  ]);
  const id = /with id ([0-9a-f]{8})/u.exec(said(background).output)?.[1] ?? "none";
  // It would keep the VM awake.
  const stopped = yield* work(a, [
    ["shell_output", { id }],
    ["shell_stop", { id }],
  ]);
  const before = said(stopped);
  yield* self(a, "echo > left-behind");
  const slept = yield* Effect.forEach([a, b], (threadId) => awaitHibernated(client, threadId), {
    concurrency: "unbounded",
  });
  const loginGone = yield* recordOf(loginVm).pipe(
    Effect.map((record) => record === undefined),
    Effect.repeat({ schedule: Schedule.spaced("500 millis"), until: (gone) => gone }),
    Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.succeed(false) }),
  );
  const snapshots = (yield* fs.readDirectory(loginDirectory)).filter((name) =>
    name.startsWith("hibernation"),
  );
  const woken = yield* work(a, [
    ["shell", { command: `cat ${BOOT_ID}` }],
    ["shell_output", { id }],
  ]);
  const wokenBoot = yield* self(a, `cat ${BOOT_ID}; ls -A`);
  push(
    "A background command can be read and stopped, and then the idle thread's VM hibernates and a tool wakes it",
    slept.every(Boolean) &&
      said(woken).output.startsWith(workBoots[0]!.trim()) &&
      before.output.includes(`(still running)\n${nonce}-background`) &&
      before.output.includes("Stopped.") &&
      said(woken).output.includes("(ended without an exit code"),
    `${before.output.replaceAll("\n", " ")}; hibernated: ${slept.join(", ")}; ${said(woken).output.replaceAll("\n", " ")}`,
  );
  push(
    "The login VM stops without a snapshot and starts cold, and the agent loads its session there, in an empty folder",
    loginGone &&
      snapshots.length === 0 &&
      wokenBoot.output.length === 36 &&
      wokenBoot.output !== heldBoot &&
      said(woken).session === before.session &&
      said(woken).prompt === before.prompt + 2,
    `stopped: ${loginGone}; left: ${snapshots.join(", ") || "no snapshot"}; boots: ${heldBoot}, ${wokenBoot.output}; prompt ${before.prompt}, then ${said(woken).prompt}`,
  );
  const nekotLive = yield* tokenOf(a);
  const askWith = (nekot: string) => `${tokenFrom(nekot)}; ask work`;
  const withOld = yield* self(a, `${ASK_WITH_TOKEN}; ${askWith(nekotA)}; ${askWith(nekotLive)}`);
  push(
    "A token ends with its process",
    nekotLive !== nekotA && withOld.output === "403 200",
    `the old one, then the new one: ${withOld.output}`,
  );

  yield* Console.log("Stopping a turn, and ending each VM in the middle of one...");
  const running = Effect.fnUntraced(function* (mark: string, seconds: number) {
    const waiting = yield* Effect.forkChild(
      work(a, [["shell", { command: `echo > /tmp/${nonce}-${mark}; sleep ${seconds}` }]]),
    );
    yield* inWorkVm(a, (terminal) =>
      terminal.shell(
        `for i in $(seq 300); do [ -e /tmp/${nonce}-${mark} ] && break; sleep 0.1; done`,
        "the start of a command",
      ),
    );
    return waiting;
  });
  const agentAt = `cat ${BOOT_ID}`;
  const beforeStop = yield* self(a, agentAt);
  const waiting = yield* running("stop", 4321);
  const { runs } = yield* client["orchestration.getThreadProjection"]({ threadId: a });
  yield* client["orchestration.dispatchCommand"]({
    type: "run.interrupt",
    commandId: CommandId.make(yield* randomId),
    threadId: a,
    runId: runs.at(-1)!.id,
  });
  const [stopping, interrupted] = yield* Effect.timed(Fiber.join(waiting));
  const stopSeconds = Math.round(Duration.toSeconds(stopping));
  const sleepsLeft = (seconds: number) =>
    inWorkVm(a, (terminal) =>
      terminal.shell(
        `for i in $(seq 50); do n=$(grep -lzs '^${seconds}$' /proc/[0-9]*/cmdline | wc -l); [ $n = 0 ] && break; sleep 0.1; done; echo $n`,
        "the ended command",
      ),
    ).pipe(Effect.map(Number));
  const remaining = yield* sleepsLeft(4321);
  const afterStop = yield* self(a, agentAt);
  push(
    "Stop ends the command in the thread's VM, and the agent goes on",
    interrupted.runs.at(-1)?.status === "interrupted" &&
      remaining === 0 &&
      // Without T3 Code the command would end with the tool's own limit, after two minutes.
      stopSeconds < 30 &&
      afterStop.output === beforeStop.output &&
      afterStop.process === beforeStop.process,
    `the turn: ${interrupted.runs.at(-1)?.status}; its command: ${remaining} processes, after ${stopSeconds} s; the agent: ${[beforeStop, afterStop].map(({ output, process }) => `${process} in ${output}`).join(", then ")}`,
  );
  const leaving = said(yield* turn(a, `Leave: echo > /tmp/${nonce}-leave; sleep 4322`));
  const leftBehind = yield* sleepsLeft(4322);
  const wasThere = yield* shell(a, `ls /tmp/${nonce}-leave`);
  push(
    "A command that the agent doesn't wait for ends with its turn",
    leaving.output === "left" &&
      leftBehind === 0 &&
      wasThere.output === `/tmp/${nonce}-leave` &&
      wasThere.process === leaving.process,
    `${leaving.output}; ran: ${wasThere.output}; now: ${leftBehind} processes`,
  );

  const stopVm = Effect.fnUntraced(function* (vmId: VmId) {
    const record = yield* recordOf(vmId);
    if (record === undefined) return yield* Effect.die("The VM isn't running.");
    yield* units.stop(record.unit);
  });
  const cutWork = yield* running("work", 300);
  yield* stopVm(VmId.make(a));
  const cut = yield* Fiber.join(cutWork);
  const afterCut = yield* shell(a, `cat ${BOOT_ID} made/new.txt`);
  push(
    "The thread's VM ends in the middle of a command: the agent is told, and goes on in the VM's next boot",
    completed(cut) &&
      said(cut).output.includes("the VM stopped while the command ran") &&
      afterCut.output.includes(`${nonce}-three`) &&
      !afterCut.output.includes(workBoots[0]!.trim()) &&
      afterCut.session === before.session,
    `${summary(cut)}; then: ${afterCut.output.replaceAll("\n", " ")}`,
  );
  const cutLogin = yield* running("login", 300);
  yield* stopVm(loginVm);
  const lost = yield* Fiber.join(cutLogin);
  const afterLost = yield* self(a, `cat ${BOOT_ID}`);
  const orphans = yield* sleepsLeft(300);
  push(
    "The login VM ends in the middle of a turn: the turn fails and its command ends, and the next one loads the session",
    !completed(lost) &&
      orphans === 0 &&
      afterLost.output.length === 36 &&
      afterLost.output !== wokenBoot.output &&
      afterLost.session === before.session,
    `${lost.runs.at(-1)?.status}: ${errorsOf(lost).at(-1)}; commands left: ${orphans}; then boot ${afterLost.output}, session ${afterLost.session === before.session ? "loaded" : "new"}`,
  );

  yield* client["threads.deleteVm"]({ threadId: a });
  const afterDelete = yield* work(a, [
    ["shell", { command: `ls made 2>&1; ls acp-agent.mjs; cat ${BOOT_ID}` }],
  ]);
  const { output: deletedOutput } = said(afterDelete);
  push(
    "Delete VM deletes the thread's VM only: the session goes on in a new one",
    completed(afterDelete) &&
      deletedOutput.includes("No such file") &&
      deletedOutput.includes("\nacp-agent.mjs\n") &&
      said(afterDelete).session === before.session &&
      said(afterDelete).prompt === afterLost.prompt + 1,
    `${deletedOutput.replaceAll("\n", " ")}; session ${said(afterDelete).session === before.session ? "loaded" : "new"}`,
  );

  yield* Console.log("Using a tool of the agent's own...");
  const alarm = yield* turn(a, "Run: echo own");
  const afterAlarm = yield* shell(a, "echo on");
  push(
    "A tool call that isn't one of T3 Code's ends the agent with the reason, and its session opens again",
    !completed(alarm) &&
      (errorsOf(alarm).at(-1) ?? "").includes("used a tool of its own") &&
      !lastItems(alarm).some(({ type }) => type === "command_execution") &&
      afterAlarm.output === "on" &&
      afterAlarm.session === said(afterDelete).session,
    `${alarm.runs.at(-1)?.status}: ${errorsOf(alarm).at(-1)}; then: ${afterAlarm.output}`,
  );

  const doomed = yield* self(b, "true");
  const isThere = `[ -d /proc/${doomed.process} ] && echo there || echo gone`;
  const there = yield* self(a, isThere);
  yield* client["orchestration.dispatchCommand"]({
    type: "thread.delete",
    commandId: CommandId.make(yield* randomId),
    threadId: b,
  });
  const gone = yield* self(
    a,
    `for i in $(seq 100); do [ -d /proc/${doomed.process} ] || break; sleep 0.1; done; ${isThere}`,
  );
  push(
    "Deleting a thread ends its process in the login VM",
    there.output === "there" && gone.output === "gone",
    `before: ${there.output}; after: ${gone.output}`,
  );

  const hidden = yield* self(a, 'echo "$TOKEN"');
  const searchFor = Effect.fnUntraced(function* (texts: ReadonlyArray<string>) {
    const { stdout } = yield* exec(
      "grep",
      ["-rlaF", ...texts.flatMap((text) => ["-e", text]), path.join(base, "userdata"), input.logs],
      { env: { PATH } },
    );
    return stdout.trim().split("\n").filter(Boolean);
  });
  const leaks = yield* searchFor(tokens);
  const controls = [...(yield* searchFor(tokens.map(reversed))), ...(yield* searchFor([a]))];
  push(
    "No token is in the database, the logs or the native log, nor in what the agent says",
    hidden.output === "(token)" &&
      leaks.length === 0 &&
      controls.some((file) => file.includes("statev2.sqlite")) &&
      controls.some((file) => file.includes("/logs/provider/")),
    `said: ${hidden.output}; ${tokens.length} tokens in: ${leaks.map((file) => path.relative(base, file)).join(", ") || "no file"}; reversed, as they were given, or the thread: ${controls.map((file) => path.basename(file)).join(", ")}`,
  );

  yield* shell(a, `echo ${nonce} > kept.txt`);
  return { threadId: a, nonce };
});

/** The same thread, on the next server. */
export const proveLoginRestart = Effect.fn("vmProve.acpLoginRestart")(function* (
  input: LoginProof,
  thread: { readonly threadId: ThreadId; readonly nonce: string },
) {
  const { shell, push } = makeTurns(input);
  const { client } = input;
  const before = said(
    yield* client["orchestration.getThreadProjection"]({ threadId: thread.threadId }),
  );
  const after = yield* shell(thread.threadId, "cat kept.txt");
  push(
    "After a restart of the server the agent loads its session, and works in the same thread's VM",
    after.output === thread.nonce &&
      after.session === before.session &&
      after.prompt === before.prompt + 1,
    `${after.output}; prompt ${before.prompt}, then ${after.prompt}`,
  );
});
