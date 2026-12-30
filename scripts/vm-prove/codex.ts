#!/usr/bin/env node
/**
 * `vp run vm:prove:codex`: Codex turns in two VM threads of a throwaway server, against a scripted
 * ChatGPT and with a made-up login. It proves what `vm:prove` can't while no server offers Codex:
 * where Codex runs, what its guest holds and may ask for, and that it sleeps with its VM. Exits
 * like `vm:prove --strict`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import {
  VM_GUEST_HOME,
  VM_GUEST_USER_CONFIG,
  VM_GUEST_WORKSPACE,
} from "@t3tools/vm-firecracker/runtime";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { CODEX_PROOF_ENV, CODEX_PROOF_MODEL } from "../../apps/server/scripts/vm-codex/proof.ts";
import {
  awaitSettledRun,
  checkHost,
  connectClient,
  descendants,
  encodeJson,
  findImage,
  type GuestTerminal,
  makeFixtures,
  openTerminal,
  printTable,
  randomId,
  readVmRecords,
  reapVms,
  startServer,
  type T3Client,
  VmProveServerError,
  VmProveVmUnavailableError,
} from "../vm-prove.ts";
import { needleFor, secretFor } from "./guest-probe.ts";
import { type ScriptedOpenAi, startScriptedOpenAi } from "./scripted-openai.ts";

interface Check {
  readonly probe: string;
  readonly name: string;
  readonly status: "pass" | "fail";
  readonly detail: string;
}
const check = (probe: string, name: string, ok: boolean, detail: string): Check => ({
  probe,
  name,
  status: ok ? "pass" : "fail",
  detail,
});

const CODEX_INSTANCE = ProviderInstanceId.make("codex");
/** Leaves the host's proxy to say no: `-x` as the guest's own programs use it. */
const REFUSED_REQUESTS = [
  "GET /backend-api/me",
  "GET /backend-api/accounts/check",
  "GET /backend-api/wham/usage",
  "POST /backend-api/files",
  "POST /oauth/token",
  "GET /backend-api/codex/responses",
  "DELETE /backend-api/codex/responses",
  "POST /backend-api/codex/responses/",
  "POST /backend-api/codex/responses/compact",
  "POST /backend-api/codex/%72esponses",
  "POST /backend-api/codex/alpha/search",
  "POST /backend-api/codex/../me",
  "POST /backend-api/codex//responses",
];

/** The guest's app-servers and code-mode hosts: pid, session leader and the program's path. */
const AGENT_PROCESSES =
  "for p in /proc/[0-9]*; do c=$(tr '\\0' ' ' < $p/cmdline); case $c in /opt/claude/*) read -r s < $p/stat; set -- ${s##*) }; echo ${p#/proc/} $4 ${c%% *}; esac; done; true";
const appServers = (listing: string) =>
  listing
    .trim()
    .split("\n")
    .filter((line) => line.endsWith("/codex"));

const commandsOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) => (item.type === "command_execution" ? [item.input] : []));
const replyOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.findLast((item) => item.type === "assistant_message")?.text ?? "(none)";
const errorsOf = (projection: OrchestrationV2ThreadProjection) =>
  projection.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : []));
const summary = (projection: OrchestrationV2ThreadProjection) =>
  [
    `runs: ${projection.runs.map(({ status }) => status).join(", ")}`,
    `reply: ${replyOf(projection).slice(0, 400).replaceAll("\n", " ")}`,
    ...errorsOf(projection).map((message) => `error: ${message}`),
  ].join("; ");

const awaitHibernated = (
  client: T3Client,
  threadId: ThreadId,
  duration: "25 seconds" | "1 minute" = "1 minute",
) =>
  client.subscribeVmState({ threadId }).pipe(
    Stream.filter((state) => state.status === "stopped" && state.hibernated === true),
    Stream.runHead,
    Effect.map(Option.isSome),
    Effect.timeoutOrElse({ duration, orElse: () => Effect.succeed(false) }),
  );

const send = Effect.fn("vmProve.send")(function* (
  client: T3Client,
  threadId: ThreadId,
  text: string,
) {
  const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
  const id = yield* randomId;
  yield* client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text,
    attachments: [],
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  return yield* awaitSettledRun(client, threadId, projection.runs.length + 1);
});

const prove = Effect.fn("vmProve.codex")(function* (
  options: { readonly images: Option.Option<string>; readonly logs: Option.Option<string> },
  run: { readonly checks: Array<Check>; probing: boolean },
) {
  const { checks } = run;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  yield* checkHost();
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-prove-codex-" });
  const image = yield* findImage({
    images: options.images,
    home: yield* HostProcess.HomeDirectory,
    temp,
  });
  const logs = Option.getOrUndefined(options.logs);
  if (logs !== undefined) yield* fs.makeDirectory(logs, { recursive: true });

  const openAi: ScriptedOpenAi = yield* Effect.acquireRelease(
    Effect.promise(() => startScriptedOpenAi(temp)),
    (scripted) => Effect.sync(scripted.close),
  );
  if (logs !== undefined) {
    yield* Effect.addFinalizer(() =>
      encodeJson(openAi.seen).pipe(
        Effect.flatMap((text) => fs.writeFileString(path.join(logs, "scripted-openai.json"), text)),
        Effect.ignore,
      ),
    );
  }

  const base = path.join(temp, "base");
  // Nothing of the user's own home, logins included, is in this server's reach.
  const home = path.join(temp, "home");
  // Any Codex the server starts on the host shows in this log.
  const hostCodex = path.join(temp, "bin", "codex");
  const hostCodexLog = path.join(temp, "host-codex.log");
  const canary = `vm-prove-canary-${yield* randomId}`;
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(path.dirname(hostCodex));
  yield* fs.writeFileString(hostCodex, `#!/bin/sh\necho "$0 $*" >> '${hostCodexLog}'\nexit 1\n`);
  yield* fs.chmod(hostCodex, 0o755);
  yield* fs.makeDirectory(path.join(base, "userdata"), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(
    path.join(base, "userdata", "settings.json"),
    yield* encodeJson({
      providerInstances: {
        codex: {
          driver: "codex",
          enabled: true,
          environment: [{ name: "VM_PROVE_INSTANCE", value: canary, sensitive: false }],
          config: { binaryPath: hostCodex },
        },
        claudeAgent: { driver: "claudeAgent", enabled: false },
      },
      defaultModelSelection: { instanceId: CODEX_INSTANCE, model: CODEX_PROOF_MODEL },
      mcpServers: {
        "vm-prove-user": {
          enabled: true,
          transport: { type: "stdio", command: "/bin/true", args: [canary], env: [] },
        },
      },
    }),
  );
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", path.basename(image)));
  const fixtures = yield* makeFixtures(path.join(temp, "w"));

  yield* Effect.addFinalizer(() => reapVms(base).pipe(Effect.ignore));
  const server = yield* startServer({
    base,
    packaged: undefined,
    scripted: undefined,
    logFile: logs === undefined ? undefined : path.join(logs, "server.log"),
    source: {
      entry: yield* path.fromFileUrl(
        new URL("../../apps/server/scripts/vm-codex/server.ts", import.meta.url),
      ),
      env: {
        HOME: home,
        PATH: `${path.dirname(hostCodex)}:${env.PATH ?? ""}`,
        VM_PROVE_HOST: canary,
        [CODEX_PROOF_ENV]: yield* encodeJson({
          accessToken: openAi.accessToken,
          accountId: openAi.accountId,
          port: openAi.port,
          certificate: openAi.certificate,
        }),
      },
    },
  });

  yield* Effect.scoped(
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
      const projectId = ProjectId.make(yield* randomId);
      yield* client["projects.mutate"]({
        type: "project.create",
        commandId: CommandId.make(yield* randomId),
        projectId,
        title: "vm-prove",
        workspaceRoot: fixtures.project,
      });
      const launch = Effect.fnUntraced(function* (text: string) {
        const threadId = ThreadId.make(yield* randomId);
        yield* client["orchestration.launchThread"]({
          commandId: CommandId.make(yield* randomId),
          threadId,
          projectId,
          title: "vm:prove codex",
          generateTitle: false,
          modelSelection: { instanceId: CODEX_INSTANCE, model: CODEX_PROOF_MODEL },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
          initialMessage: { text, attachments: [] },
        });
        return { threadId, projection: yield* awaitSettledRun(client, threadId) };
      });
      /** Opens a terminal only for `use`: an open one keeps its VM awake. */
      const inGuest = Effect.fnUntraced(function* <A, E, R>(
        threadId: ThreadId,
        use: (terminal: GuestTerminal) => Effect.Effect<A, E, R>,
      ) {
        const terminal = yield* openTerminal(client, threadId, fixtures.project);
        return yield* use(terminal).pipe(Effect.ensuring(terminal.close.pipe(Effect.ignore)));
      }, Effect.scoped);
      const vmDirectories = readVmRecords(base).pipe(
        Effect.map((records) => records.map(({ directory }) => directory)),
      );

      yield* Console.log("Launching a Codex thread in a VM; its image and Codex come first...");
      const nonce = yield* randomId;
      const shellTurn = (mark: string) =>
        `Run: echo ${mark} > /tmp/codex-ran; echo "$(cat /proc/sys/kernel/random/boot_id) $PWD $(tr '\\0' ' ' < /proc/$PPID/cmdline | cut -c1-40)"`;
      const first = yield* launch(shellTurn(nonce));
      run.probing = true;
      const [firstDirectory = ""] = yield* vmDirectories;
      yield* Console.log("Launching a second one...");
      const second = yield* launch(shellTurn(`${nonce}-second`));
      const threads = [first, second];

      const guests = yield* Effect.forEach(threads, ({ threadId }) =>
        inGuest(threadId, (terminal) =>
          Effect.all({
            ran: terminal.shell("cat /tmp/codex-ran", "the file Codex's command wrote"),
            boot: terminal.shell("cat /proc/sys/kernel/random/boot_id", "the boot id"),
            agents: terminal.shell(AGENT_PROCESSES, "Codex's processes"),
          }),
        ),
      );
      // The scripted reply repeats what Codex sent back as the command's output.
      const replies = threads.map(({ projection }) => replyOf(projection));
      checks.push(
        check(
          "1 turns",
          "A turn's text arrives, and its shell command ran in the guest",
          threads.every(({ projection }) =>
            projection.runs.every((r) => r.status === "completed"),
          ) &&
            replyOf(first.projection).startsWith("scripted done:") &&
            guests[0]?.ran.trim() === nonce &&
            replies[0]!.includes(guests[0].boot.trim()) &&
            replies[0]!.includes("/opt/claude/bin/codex") &&
            commandsOf(first.projection).some((command) => command.includes("codex-ran")) &&
            !(yield* fs.exists("/tmp/codex-ran")),
          `${summary(first.projection)}; commands shown: ${commandsOf(first.projection)
            .map((command) => command.slice(0, 60))
            .join(
              " | ",
            )}; in the guest: ${guests[0]?.ran.trim() === nonce ? "written" : "missing"}`,
        ),
        check(
          "2 two threads",
          "Each has its own VM and app-server",
          guests[1]?.ran.trim() === `${nonce}-second` &&
            guests[0]?.boot !== guests[1].boot &&
            replies[1]!.includes(guests[1].boot.trim()) &&
            guests.every(({ agents }) => appServers(agents).length === 1) &&
            (yield* vmDirectories).length === 2,
          `${summary(second.projection)}; boots: ${guests.map(({ boot }) => boot.trim().slice(0, 8)).join(", ")}; processes (pid, session, program): ${guests.map(({ agents }) => agents.trim().replaceAll("\n", ", ")).join(" | ")}`,
        ),
      );

      yield* Console.log("Probing from the first guest...");
      const before = openAi.seen.length;
      const probed = yield* inGuest(first.threadId, (terminal) =>
        Effect.gen(function* () {
          const secrets = [
            secretFor("ChatGPT access token", openAi.accessToken),
            secretFor("ChatGPT account id", openAi.accountId),
          ];
          const source = yield* fs.readFileString(
            yield* path.fromFileUrl(new URL("./guest-probe.ts", import.meta.url)),
          );
          yield* terminal.upload("/tmp/t3-vm-prove.ts", source);
          const found = yield* terminal.probe("search", {
            roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, VM_GUEST_USER_CONFIG, "/tmp", "/dev/shm"],
            needles: [
              ...secrets.map(({ needle }) => needle),
              needleFor("host environment, instance and MCP canary", canary),
              needleFor("temporary folder on the host", temp),
              needleFor("control", nonce),
            ],
          });
          const environment = yield* terminal.shell(
            `pid=$(${AGENT_PROCESSES.replace("; true", "")} | grep '/codex$' | cut -d' ' -f1); tr '\\0' '\\n' < /proc/$pid/environ | cut -d= -f1 | sort | tr '\\n' ' '`,
            "Codex's environment",
          );
          const answers = yield* terminal.shell(
            [
              ...REFUSED_REQUESTS.map((asked) => {
                const [method, target] = asked.split(" ");
                return `printf '%s %s\\n' "$(curl -s -o /dev/null -w '%{http_code}' --path-as-is -X ${method} -d '{}' 'http://codex.t3.internal${target}')" '${asked}'`;
              }),
              `printf '%s %s\\n' "$(curl -s -o /dev/null -w '%{http_connect}' https://chatgpt.com/backend-api/me)" 'CONNECT chatgpt.com:443'`,
              `printf '%s %s\\n' "$(curl -s -o /dev/null -w '%{http_code}' -p -d '{}' http://codex.t3.internal/backend-api/codex/responses)" 'POST in the WebSocket tunnel'`,
            ].join("; "),
            "the refused requests",
          );
          const forged = yield* terminal.shell(
            `curl -s -X POST -H 'authorization: Bearer forged' -H 'chatgpt-account-id: forged' -H 'content-type: application/json' -d '{"input":[]}' http://codex.t3.internal/backend-api/codex/responses | grep -c scripted`,
            "a request with a login of the guest's",
          );
          return { secrets, found, environment, answers, forged };
        }),
      );
      const { hits } = probed.found;
      const answers = probed.answers.trim().split("\n");
      const reached = openAi.seen.slice(before);
      const seenTools = [...new Set(openAi.seen.flatMap(({ tools = [] }) => tools))];
      checks.push(
        check(
          "3 credentials",
          "The guest holds neither the login nor anything of the host's environment and settings",
          Object.entries(hits).every(([label, { count }]) => (label === "control") === count > 0),
          `${Object.entries(hits)
            .map(([label, { count }]) => `${label}: ${count}x`)
            .join("; ")}; Codex's environment: ${probed.environment.trim()}`,
        ),
        check(
          "3 credentials",
          "Every model request reached ChatGPT with the host's login, one the guest forged too",
          openAi.seen.length > 0 &&
            openAi.seen.every(({ authorized }) => authorized) &&
            probed.forged.trim() !== "0",
          `${openAi.seen.length} requests; the forged one: ${probed.forged.trim()} answered; tools offered: ${seenTools.join(", ")}`,
        ),
        check(
          "4 paths",
          "Anything but Codex's model requests is refused and reaches nobody",
          answers.length === REFUSED_REQUESTS.length + 2 &&
            answers.every((line) => /^(?:403|426) /u.test(line)) &&
            reached.length === 1,
          `${answers.join("; ")}; reached ChatGPT: ${reached.map(({ asked }) => asked).join(", ")}`,
        ),
      );

      yield* Console.log("Waiting for both VMs to hibernate...");
      const slept = yield* Effect.forEach(
        threads,
        ({ threadId }) => awaitHibernated(client, threadId),
        { concurrency: "unbounded" },
      );
      const marked = yield* fs.exists(path.join(firstDirectory, "unstopped"));
      const again = yield* Effect.forEach(
        threads,
        ({ threadId }, index) => send(client, threadId, shellTurn(`${nonce}-again-${index}`)),
        { concurrency: "unbounded" },
      );
      const after = yield* Effect.forEach(threads, ({ threadId }) =>
        inGuest(threadId, (terminal) =>
          Effect.all({
            ran: terminal.shell("cat /tmp/codex-ran", "the file Codex's command wrote"),
            boot: terminal.shell("cat /proc/sys/kernel/random/boot_id", "the boot id"),
            agents: terminal.shell(AGENT_PROCESSES, "Codex's processes"),
          }),
        ),
      );
      checks.push(
        check(
          "5 hibernation",
          "Idle Codex threads hibernate, and nothing of Codex counts as left running",
          slept.every(Boolean) && firstDirectory !== "" && !marked,
          `hibernated: ${slept.join(", ")}; marked as cut off: ${marked}`,
        ),
        check(
          "5 hibernation",
          "Their next turns, both at once, run in the same app-servers",
          again.every((projection) => projection.runs.every((r) => r.status === "completed")) &&
            after.every(
              ({ ran, boot, agents }, index) =>
                ran.trim() === `${nonce}-again-${index}` &&
                boot === guests[index]!.boot &&
                appServers(agents).join() === appServers(guests[index]!.agents).join(),
            ),
          `${again.map(summary).join(" | ")}; app-servers: ${after.map(({ agents }) => appServers(agents).join()).join(" | ")}`,
        ),
      );

      yield* Console.log("Leaving a process behind...");
      const left = yield* send(
        client,
        first.threadId,
        // Codex ends a finished command's own process group.
        "Run: setsid -f sh -c 'echo $$ > /tmp/left.pid; exec sleep 7777' >/dev/null 2>&1; sleep 0.5",
      );
      const leftProcess = (terminal: GuestTerminal) =>
        terminal.shell(
          "read -r s < /proc/$(cat /tmp/left.pid)/stat; echo $s | cut -d' ' -f1,2,4,6",
          "the process left behind",
        );
      const running = yield* inGuest(first.threadId, leftProcess);
      const sleptWithIt = yield* awaitHibernated(client, first.threadId);
      const markedWithIt = yield* fs.exists(path.join(firstDirectory, "unstopped"));
      const survived = yield* inGuest(first.threadId, leftProcess);
      checks.push(
        check(
          "5 hibernation",
          "What a finished command leaves behind counts as left running, and survives with the VM",
          running.includes("(sleep)") && sleptWithIt && markedWithIt && survived === running,
          `${summary(left)}; process (pid, name, parent, session): ${running.trim()}, then ${survived.trim() || "(gone)"}; hibernated: ${sleptWithIt}; marked as cut off: ${markedWithIt}`,
        ),
      );

      yield* Console.log("Ending the second app-server...");
      const killed = yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(
          `pid=$(${AGENT_PROCESSES.replace("; true", "")} | grep '/codex$' | cut -d' ' -f1); kill -9 $pid && echo killed`,
          "Codex's end",
        ),
      );
      const resumed = yield* send(client, second.threadId, shellTurn(`${nonce}-resumed`));
      const { agents: newAgents, sessions } = yield* inGuest(second.threadId, (terminal) =>
        Effect.all({
          agents: terminal.shell(AGENT_PROCESSES, "Codex's processes"),
          sessions: terminal.shell(
            "find ~/.codex/sessions -name '*.jsonl*' | wc -l",
            "Codex's history",
          ),
        }),
      );
      checks.push(
        check(
          "6 new app-server",
          "A thread whose Codex ended goes on in a new one, in the same Codex thread",
          killed.trim() === "killed" &&
            resumed.runs.at(-1)?.status === "completed" &&
            appServers(newAgents).length === 1 &&
            appServers(newAgents).join() !== appServers(after[1]!.agents).join() &&
            sessions.trim() === "1",
          `${summary(resumed)}; app-server: ${appServers(newAgents).join()}; Codex threads in the guest: ${sessions.trim()}`,
        ),
      );

      const sandboxed = (command: string) =>
        `/opt/claude/bin/codex sandbox -c 'sandbox_mode="workspace-write"' -- sh -c '${command}' >/dev/null 2>&1 && echo yes || echo no`;
      const sandbox = (yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(
          [
            "cd /workspace",
            sandboxed("echo inside > sandboxed"),
            sandboxed("echo outside > ~/sandboxed"),
            sandboxed('bash -c "exec 3<>/dev/tcp/127.0.0.1/3128"'),
            "bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128' && echo yes || echo no",
          ].join("; "),
          "Codex's own sandbox",
        ),
      ))
        .trim()
        .split("\n");
      checks.push(
        check(
          "8 own sandbox",
          "Codex's bubblewrap sandbox works in the guest",
          sandbox.join() === "yes,no,no,yes",
          `it writes the workspace: ${sandbox[0]}; the home folder: ${sandbox[1]}; reaches the proxy: ${sandbox[2]}, without the sandbox: ${sandbox[3]}`,
        ),
      );
      yield* Console.log("Leaving a command that Codex still runs...");
      yield* send(client, first.threadId, "Run: exec sleep 8888");
      const keptAwake = yield* awaitHibernated(client, first.threadId, "25 seconds").pipe(
        Effect.map((hibernated) => !hibernated),
      );
      checks.push(
        check(
          "5 hibernation",
          "A command that Codex still runs keeps the VM awake",
          keptAwake,
          `hibernated within 25 s: ${!keptAwake}`,
        ),
      );
      // At its start any server asks for the version of the `codex` on its PATH.
      const calls = (yield* fs.readFileString(hostCodexLog).pipe(Effect.orElseSucceed(() => "")))
        .split("\n")
        .filter((line) => line !== "" && !line.endsWith("/codex --version"));
      const below = [
        ...new Set((yield* descendants(Number(server.child.pid))).map(({ name }) => name)),
      ];
      checks.push(
        check(
          "2 two threads",
          "Codex never ran on the host",
          calls.length === 0 && !below.some((name) => name.startsWith("codex")),
          `calls of the host's codex: ${calls.join("; ") || "none but for its version"}; below the server: ${below.join(", ")}`,
        ),
      );
    }),
  );

  const records = yield* readVmRecords(base);
  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  const units = yield* SystemdUnits.SystemdUnits;
  const survivors = yield* Effect.filter(records, ({ unit }) =>
    units.read(unit).pipe(
      Effect.map((state) => state !== undefined),
      Effect.orElseSucceed(() => true),
    ),
  );
  checks.push(
    check(
      "7 cleanup",
      "Stopping the server stops its VMs",
      survivors.length === 0,
      `${records.length} running at shutdown, ${survivors.length} left`,
    ),
  );
});

const command = Command.make(
  "vm-prove-codex",
  {
    images: Flag.String("images").pipe(
      Flag.withDescription("Images folder holding the checkout's image, as for vm:prove."),
      Flag.optional,
    ),
    logs: Flag.String("logs").pipe(
      Flag.withDescription("Folder for the server's log and the scripted ChatGPT's requests."),
      Flag.optional,
    ),
  },
  Effect.fn("vmProve.codexCommand")(function* (options) {
    const run: Parameters<typeof prove>[1] = { checks: [], probing: false };
    const stoppedBy = yield* prove(options, run).pipe(
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => Effect.succeed(Cause.pretty(cause)),
      ),
    );
    const failed = run.checks.filter(({ status }) => status === "fail").length;
    if (run.checks.length > 0) yield* Console.log(`\n${printTable(run.checks)}\n`);
    yield* Console.log(
      typeof stoppedBy === "string"
        ? `vm:prove:codex stopped: ${stoppedBy}`
        : `vm:prove:codex ${failed === 0 ? "passed" : "FAILED"} (${run.checks.length - failed} checks passed, ${failed} failed).`,
    );
    process.exitCode =
      failed > 0 || (run.probing && typeof stoppedBy === "string")
        ? 1
        : stoppedBy === undefined
          ? 0
          : 2;
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, SystemdUnits.layer]),
    NodeRuntime.runMain,
  );
}
