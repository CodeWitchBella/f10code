#!/usr/bin/env node
/**
 * `vp run vm:prove:acp`: ACP agents in VMs of a throwaway server, which alone allows them. Upstream's
 * scripted agent (`dev-replay-agent.ts`) shows that its adapter works with one in a guest, and
 * `acp-agent.mjs` what an agent can do there. No agent signs in. Exits like `vm:prove --strict`.
 */
import * as NodeSqlite from "node:sqlite";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { VM_GUEST_HOME, VM_GUEST_WORKSPACE } from "@t3tools/vm-firecracker/runtime";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  checkHost,
  descendants,
  ECHO_SERVER_SOURCE,
  encodeJson,
  exec,
  findImage,
  type GuestTerminal,
  makeFixtures,
  openTerminal,
  randomId,
  readVmRecords,
  HOLD_SECONDS,
  killSlowly,
  reapVms,
  startServer,
  VM_PROVE_ECHO_TEXT,
} from "../vm-prove.ts";
import {
  LOGIN,
  LOGIN_HOST,
  OTHER_LOGIN,
  proveLogin,
  proveLoginRestart,
  THREAD_HOST,
} from "./acp-login.ts";
import { proveOpenCode } from "./acp-opencode.ts";
import { proveManyOpenCodes } from "./acp-opencode-many.ts";
import { proveOpenCodeAccounts, proveOpenCodeSettings } from "./acp-opencode-settings.ts";
import { proveOpenCodeThreads } from "./acp-opencode-threads.ts";
import { proveOpenCodeWaits } from "./acp-opencode-waits.ts";
import { allowInVms, ECHO_SERVER, LATE_SERVER } from "./codex-parity.ts";
import { needleFor } from "./guest-probe.ts";
import {
  awaitHibernated,
  check,
  errorsOf,
  launchVmThread,
  openProject,
  type ProofRun,
  replyOf,
  reportProof,
  send,
  summary,
  uploadFile,
} from "./turns.ts";

const AGENT = ProviderInstanceId.make("acp_agent");
const COUNTING = ProviderInstanceId.make("acp_counting");
const REPLAY = ProviderInstanceId.make("acp_replay");
const REPLAY_V2 = ProviderInstanceId.make("acp_replay_v2");
const REGISTRY = ProviderInstanceId.make("acp_registry");
const REPLAY_SCRIPT = "replay/server/scripts/dev-replay-agent.ts";
/** What the agent writes of all it is told. */
const RECEIVED = "/tmp/acp-received";
const BOOT_ID = "/proc/sys/kernel/random/boot_id";
/** Programs that upstream starts agents and installs them with, and the guest's own command. */
const TRAPPED = ["node", "npm", "npx", "uv", "uvx", "opencode"];
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/** What `acp-agent.mjs` says at the end of each turn. */
const saidBy = (projection: OrchestrationV2ThreadProjection) => {
  const [, prompt, session, process] =
    /\(prompt (\d+) of (\S+), process (\d+)\)$/u.exec(replyOf(projection)) ?? [];
  return { prompt: Number(prompt), session, process };
};
const completed = (projection: OrchestrationV2ThreadProjection) =>
  projection.runs.at(-1)?.status === "completed";
const lastError = (projection: OrchestrationV2ThreadProjection) =>
  errorsOf(projection).at(-1) ?? "";
const bootIn = (text: string) => /[0-9a-f]{8}-[0-9a-f-]{27}/u.exec(text)?.[0];

/** What the server of `base` still has to do, by its kind. */
const unfinishedWork = Effect.fn("vmProve.unfinishedWork")(function* (base: string) {
  const path = yield* Path.Path;
  return yield* Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(path.join(base, "userdata", "statev2.sqlite"), {
      readOnly: true,
      timeout: 5_000,
    });
    try {
      return database
        .prepare(
          `SELECT effect_type FROM orchestration_v2_effect_outbox
           WHERE status IN ('pending', 'running')`,
        )
        .all()
        .map((row) => String(row.effect_type));
    } finally {
      database.close();
    }
  });
});

const prove = Effect.fn("vmProve.acp")(function* (
  options: { readonly images: Option.Option<string>; readonly logs: Option.Option<string> },
  run: ProofRun,
) {
  const { checks } = run;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  yield* checkHost();
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-prove-acp-" });
  const image = yield* findImage({
    images: options.images,
    home: yield* HostProcess.HomeDirectory,
    temp,
  });
  const logs = Option.getOrUndefined(options.logs) ?? temp;
  yield* fs.makeDirectory(logs, { recursive: true });

  const base = path.join(temp, "base");
  // Nothing of the user's own home, logins included, is in this server's reach.
  const home = path.join(temp, "home");
  const canary = `vm-prove-canary-${yield* randomId}`;
  yield* fs.makeDirectory(home);
  const hostFile = path.join(home, "host-file");
  yield* fs.writeFileString(hostFile, canary);
  const trapped = path.join(temp, "trapped");
  const bin = path.join(temp, "bin");
  yield* fs.makeDirectory(bin);
  for (const name of TRAPPED) {
    yield* fs.writeFileString(
      path.join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> '${trapped}'\nexit 1\n`,
      { mode: 0o755 },
    );
  }
  const echoScript = path.join(temp, "echo.mjs");
  yield* fs.writeFileString(echoScript, ECHO_SERVER_SOURCE);
  const instance = (config: object) => ({
    driver: "acpRegistry",
    enabled: true,
    environment: [{ name: "VM_PROVE_INSTANCE", value: canary, sensitive: false }],
    config,
  });
  const inWorkspace = (...args: ReadonlyArray<string>) =>
    instance({ source: "local", commandPath: "node", commandArgs: args });
  const agentScript = yield* path.fromFileUrl(new URL("./acp-agent.mjs", import.meta.url));
  const atLogin = instance({
    source: "local",
    commandPath: "node",
    commandArgs: ["/opt/claude/acp-agent.mjs", "--login"],
  });
  const marker = `vm-prove-login-marker-${yield* randomId}`;
  // A VM links its drives, so they have to be on its file system.
  const drive = path.join(base, "vm", "vm-prove-agent.squashfs");
  const driveFiles = path.join(temp, "drive");
  yield* fs.makeDirectory(driveFiles);
  yield* fs.makeDirectory(path.dirname(drive), { recursive: true });
  yield* fs.copyFile(agentScript, path.join(driveFiles, "acp-agent.mjs"));
  yield* fs.writeFileString(path.join(driveFiles, "marker"), marker);
  yield* exec("mksquashfs", [driveFiles, drive, "-quiet", "-no-progress", "-all-root"], {
    env: { PATH: env.PATH },
  });
  yield* fs.chmod(drive, 0o444);
  yield* fs.makeDirectory(path.join(base, "userdata"), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(
    path.join(base, "userdata", "settings.json"),
    yield* encodeJson({
      providerInstances: {
        [AGENT]: inWorkspace(`${VM_GUEST_WORKSPACE}/acp-agent.mjs`),
        [COUNTING]: inWorkspace(`${VM_GUEST_WORKSPACE}/acp-agent.mjs`, "--count"),
        [REPLAY]: inWorkspace(`${VM_GUEST_WORKSPACE}/${REPLAY_SCRIPT}`),
        [REPLAY_V2]: inWorkspace(`${VM_GUEST_WORKSPACE}/${REPLAY_SCRIPT}`, "--acp-v2"),
        [LOGIN]: atLogin,
        [OTHER_LOGIN]: atLogin,
        [REGISTRY]: instance({
          source: "registry",
          agentId: "gemini",
          commandPath: "node",
          commandArgs: [`${VM_GUEST_WORKSPACE}/acp-agent.mjs`],
        }),
        claudeAgent: { driver: "claudeAgent", enabled: false },
        codex: { driver: "codex", enabled: false },
      },
      defaultModelSelection: { instanceId: AGENT, model: "default" },
      vmNetworkAllowlist: [THREAD_HOST],
      mcpServers: Object.fromEntries(
        [ECHO_SERVER, LATE_SERVER].map((name) => [
          name,
          {
            enabled: true,
            vmThreads: name === ECHO_SERVER,
            transport: {
              type: "stdio",
              command: process.execPath,
              args: [echoScript],
              env: [
                { name: "VM_PROVE_ECHO_LOG", value: path.join(temp, canary), sensitive: false },
              ],
            },
          },
        ]),
      ),
    }),
  );
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", path.basename(image)));

  const fixtures = yield* makeFixtures(path.join(temp, "w"));
  const server = yield* path.fromFileUrl(new URL("../../apps/server/", import.meta.url));
  const copies: ReadonlyArray<readonly [string, string]> = [
    [agentScript, "acp-agent.mjs"],
    [path.join(server, "scripts/dev-replay-agent.ts"), REPLAY_SCRIPT],
    [path.join(server, "scripts/dev-replay"), "replay/server/scripts/dev-replay"],
    ...["todo_list", "tool_call_read_only_on_request", "acp_elicitation", "multi_turn"].map(
      (name) =>
        [
          path.join(server, "testkit/fixtures", name),
          `replay/server/testkit/fixtures/${name}`,
        ] as const,
    ),
  ];
  for (const [from, to] of copies) {
    yield* fs.makeDirectory(path.dirname(path.join(fixtures.project, to)), { recursive: true });
    yield* fs.copy(from, path.join(fixtures.project, to));
  }
  const git = (...args: ReadonlyArray<string>) =>
    exec("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: fixtures.project,
      env: { PATH: env.PATH, HOME: home },
    });
  yield* git("add", "acp-agent.mjs", "replay");
  yield* git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "Agents");
  yield* git("push", "-q", "origin", "main");

  yield* Effect.addFinalizer(() => reapVms(base).pipe(Effect.ignore));
  const serverEnv = { HOME: home, PATH: `${bin}:${env.PATH ?? ""}`, VM_PROVE_HOST: canary };
  const logins = yield* encodeJson(
    Object.fromEntries([LOGIN, OTHER_LOGIN].map((id) => [id, { drive, hosts: [LOGIN_HOST] }])),
  );
  const acpEntry = yield* path.fromFileUrl(
    new URL("../../apps/server/scripts/vm-acp/server.ts", import.meta.url),
  );
  const startAcpServer = (logFile: string) =>
    startServer({
      base,
      packaged: undefined,
      scripted: undefined,
      logFile: path.join(logs, logFile),
      source: {
        entry: acpEntry,
        env: { ...serverEnv, VM_PROVE_LOGINS: logins },
      },
    });
  const acpServer = yield* startAcpServer("server.log");

  const { agentThread, loginThread } = yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(acpServer, fixtures.project);
      const launch = (
        text: string,
        {
          instanceId = AGENT,
          model = "default",
          ...more
        }: Partial<Parameters<typeof launchVmThread>[2]> = {},
      ) => launchVmThread({ client, projectId }, text, { ...more, instanceId, model });
      const turn = (
        threadId: ThreadId,
        text: string,
        attachments?: ReadonlyArray<ChatAttachment>,
      ) => send(client, threadId, text, attachments);
      /** Opens a terminal only for `use`: an open one keeps its VM awake. */
      const inGuest = Effect.fnUntraced(function* <A, E, R>(
        threadId: ThreadId,
        use: (terminal: GuestTerminal) => Effect.Effect<A, E, R>,
      ) {
        const terminal = yield* openTerminal(client, threadId, fixtures.project);
        return yield* use(terminal).pipe(Effect.ensuring(terminal.close.pipe(Effect.ignore)));
      }, Effect.scoped);
      const refusal = <A, E extends { readonly message: string }, R>(
        effect: Effect.Effect<A, E, R>,
      ) =>
        effect.pipe(
          Effect.as("allowed"),
          Effect.catch((error) => Effect.succeed(String(error.message))),
        );
      const nonce = yield* randomId;

      const providers = yield* client["server.getConfig"]({}).pipe(
        Effect.map((config) => config.providers),
        Effect.repeat({
          schedule: Schedule.spaced("500 millis"),
          until: (found) =>
            [AGENT, REGISTRY].every((id) =>
              found.some(({ instanceId, status }) => instanceId === id && status !== "warning"),
            ),
        }),
        Effect.timeout("1 minute"),
      );
      const agent = providers.find(({ instanceId }) => instanceId === AGENT);
      const registry = providers.find(({ instanceId }) => instanceId === REGISTRY);
      const registryLaunch = yield* refusal(launch("Run: true", { instanceId: REGISTRY }));
      const otherMode = yield* refusal(launch("Run: true", { runtimeMode: "approval-required" }));
      checks.push(
        check(
          "1 state",
          "A command is offered in VMs without a check; an agent of the registry is refused, with the reason",
          agent?.status === "ready" &&
            agent.supportsVmIsolation === true &&
            agent.supportsTextGeneration === false &&
            agent.setup?.canInstall === false &&
            agent.setup.canAuthenticate === false &&
            registry?.status === "error" &&
            registry.supportsVmIsolation !== true &&
            registry.message?.includes("in a VM yet") === true &&
            registryLaunch !== "allowed",
          `${agent?.status}, modes: ${agent?.supportedRuntimeModes?.join()}; the registry's: ${registry?.status}, ${registry?.message}; launching it: ${registryLaunch}`,
        ),
        check(
          "1 state",
          "Another access than Full access is refused",
          otherMode !== "allowed" && otherMode.includes("Full access"),
          otherMode,
        ),
      );

      yield* Console.log("Launching upstream's scripted agent in a VM; its image comes first...");
      const replayed = yield* launch("Go", { instanceId: REPLAY, model: "command-output" });
      run.probing = true;
      const replayedAgain = yield* turn(replayed.threadId, "Again");
      const replayedV2 = yield* launch("Go", { instanceId: REPLAY_V2, model: "subagents" });
      const replayModels = yield* client["server.getConfig"]({}).pipe(
        Effect.map((config) =>
          config.providers
            .find(({ instanceId }) => instanceId === REPLAY)
            ?.models.map(({ slug }) => slug),
        ),
      );
      checks.push(
        check(
          "2 scripted agent",
          "Upstream's scripted agent runs turns in a guest, in ACP v1 and v2, and its models show",
          replayedAgain.runs.length === 2 &&
            replayedAgain.runs.every(({ status }) => status === "completed") &&
            replayed.projection.turnItems.some(({ type }) => type === "command_execution") &&
            replyOf(replayed.projection) !== "(none)" &&
            completed(replayedV2.projection) &&
            replayedV2.projection.subagents.length > 0 &&
            replayModels?.includes("command-output") === true,
          `v1: ${summary(replayedAgain)}; v2: ${summary(replayedV2.projection)}, ${replayedV2.projection.subagents.length} subagents; models: ${replayModels?.join(", ")}`,
        ),
      );

      yield* Console.log("Launching two threads of an agent that does as told...");
      const shell = (mark: string) =>
        `Run: echo ${mark} > /tmp/acp-ran; echo "$(cat ${BOOT_ID}) $PWD"`;
      const vmDirectories = Effect.map(readVmRecords(base), (records) =>
        records.map(({ directory }) => directory),
      );
      const others = yield* vmDirectories;
      const first = yield* launch(shell(`${nonce}-first`), { generateTitle: true });
      const [directory = ""] = (yield* vmDirectories).filter((name) => !others.includes(name));
      const second = yield* launch(shell(`${nonce}-second`));
      const threads = [first, second];
      const boots = threads.map(({ projection }) => bootIn(replyOf(projection)));
      const ran = yield* Effect.forEach(threads, ({ threadId }) =>
        inGuest(threadId, (terminal) =>
          terminal.shell(`cat /tmp/acp-ran ${BOOT_ID}`, "what the command wrote"),
        ),
      );
      checks.push(
        check(
          "3 turns",
          "A turn's text arrives, and its shell command ran in the guest, in the thread's folder",
          threads.every(
            ({ projection }, index) =>
              completed(projection) &&
              replyOf(projection).includes(` ${VM_GUEST_WORKSPACE}`) &&
              ran[index]!.includes(boots[index]!),
          ) &&
            first.projection.turnItems.some(
              (item) => item.type === "command_execution" && item.input.includes("acp-ran"),
            ) &&
            !(yield* fs.exists("/tmp/acp-ran")),
          summary(first.projection),
        ),
        check(
          "4 two threads",
          "Each has its own VM and agent",
          ran[0]!.includes(`${nonce}-first`) &&
            ran[1]!.includes(`${nonce}-second`) &&
            boots[0] !== boots[1] &&
            saidBy(first.projection).session !== saidBy(second.projection).session,
          `boots: ${boots.join(", ")}`,
        ),
      );
      // Both agents count from one: the same ids, for two threads of one provider instance.
      const counted = yield* Effect.forEach([1, 2], (number) =>
        launch(shell(`${nonce}-counted-${number}`), { instanceId: COUNTING }),
      );
      const countedAgain = yield* Effect.forEach(counted, ({ threadId }, index) =>
        turn(threadId, shell(`${nonce}-again-${index + 1}`)),
      );
      const records = yield* Effect.forEach(counted, ({ threadId }) =>
        client["orchestration.getThreadProjection"]({ threadId }),
      );
      const recordIds = records.map(({ turnItems, messages, providerTurns, providerThreads }) =>
        [turnItems, messages, providerTurns, providerThreads].flatMap((of) =>
          of.map(({ id }) => String(id)),
        ),
      );
      /** Making the VM ready is a command of the thread's too. */
      const ranOnce = (
        { turnItems }: OrchestrationV2ThreadProjection,
        ...marks: ReadonlyArray<string>
      ) =>
        marks.every(
          (mark) =>
            turnItems.filter(
              (item) =>
                item.type === "command_execution" && item.input.includes(`${nonce}-${mark}`),
            ).length === 1,
        );
      const sharedIds = recordIds[0]!.filter((id) => recordIds[1]!.includes(id));
      checks.push(
        check(
          "4 two threads",
          "Agents whose sessions and tool calls have the same ids in two guests each run their own thread",
          countedAgain.every(
            (projection, index) =>
              projection.runs.length === 2 &&
              projection.runs.every(({ status }) => status === "completed") &&
              saidBy(projection).session === "session-1" &&
              saidBy(projection).prompt === 2 &&
              ranOnce(projection, `counted-${index + 1}`, `again-${index + 1}`),
          ) && sharedIds.length === 0,
          `${countedAgain.map((projection) => `${summary(projection)}; items: ${projection.turnItems.map(({ type }) => type).join(", ")}`).join(" | ")}; records of both: ${sharedIds.join(", ") || "none"}`,
        ),
      );
      const titled = (yield* client["orchestration.getThreadProjection"]({
        threadId: first.threadId,
      })).thread;
      const commit = yield* fs
        .writeFileString(path.join(fixtures.project, "new.txt"), "new\n")
        .pipe(
          Effect.andThen(
            client["git.runStackedAction"]({
              actionId: yield* randomId,
              cwd: fixtures.project,
              action: "commit",
              projectId,
            }).pipe(Stream.runDrain),
          ),
          refusal,
        );
      yield* git("reset", "-q");
      yield* fs.remove(path.join(fixtures.project, "new.txt"));
      checks.push(
        check(
          "5 texts",
          "No agent writes a title or a commit message: the title stays, and a commit says why it fails",
          titled.title !== "" && commit.includes("No text generation provider is available"),
          `title: ${titled.title}; branch: ${titled.branch}; commit: ${commit}`,
        ),
      );

      yield* Console.log("Using tools and attachments...");
      const tool = yield* turn(
        first.threadId,
        `Call: t3-code send_to_user {"message":"${nonce}-tool"}`,
      );
      const echoed = yield* turn(first.threadId, `Call: ${ECHO_SERVER} echo`);
      const late = yield* turn(first.threadId, `Call: ${LATE_SERVER} echo`);
      const direct = yield* inGuest(first.threadId, (terminal) =>
        terminal.shell(
          `curl -s -o /dev/null -w '%{http_code}' -d '{}' http://mcp.t3.internal/servers/${LATE_SERVER}`,
          "a server that isn't opted in",
        ),
      );
      checks.push(
        check(
          "6 tools",
          "T3's tools and a server the user opted in answer for the thread, others don't",
          replyOf(tool).includes("done: 200 ") &&
            !replyOf(tool).includes('"isError":true') &&
            replyOf(echoed).includes(VM_PROVE_ECHO_TEXT) &&
            replyOf(late).includes(`no server ${LATE_SERVER}`) &&
            !direct.trim().startsWith("2"),
          `${replyOf(tool)}; ${replyOf(echoed)}; ${replyOf(late)}; asked anyway: ${direct.trim()}`,
        ),
      );
      yield* allowInVms(client, LATE_SERVER, true);
      const optedIn = yield* turn(first.threadId, `Call: ${LATE_SERVER} echo`);
      yield* allowInVms(client, LATE_SERVER, false);
      const optedOut = yield* turn(first.threadId, `Call: ${LATE_SERVER} echo`);
      checks.push(
        check(
          "6 tools",
          "Opting a server in or out reaches a running thread with its next message, in the same session",
          replyOf(optedIn).includes(VM_PROVE_ECHO_TEXT) &&
            replyOf(optedOut).includes(`no server ${LATE_SERVER}`) &&
            saidBy(optedOut).session !== undefined &&
            saidBy(optedOut).session === saidBy(late).session,
          `in: ${replyOf(optedIn)}; out: ${replyOf(optedOut)}`,
        ),
      );
      // Each change of the servers started another one.
      const processes = [saidBy(optedOut).process, saidBy(second.projection).process];
      const files = [
        yield* uploadFile(
          client,
          acpServer.origin,
          { type: "image", name: "vm-prove.png", mimeType: "image/png" },
          Buffer.from(PIXEL, "base64"),
        ),
        yield* uploadFile(
          client,
          acpServer.origin,
          { type: "file", name: "first $& $$.txt", mimeType: "text/plain" },
          Buffer.from(`${nonce}-attached`),
        ),
      ];
      const guestFolder = `${VM_GUEST_HOME}/.t3/attachments`;
      const attached = yield* turn(
        first.threadId,
        `Run: cat ${guestFolder}/*/first*.txt; tail -n1 ${RECEIVED} | grep -o '"type":"image"\\|${guestFolder}/[^"]*[$]&[^"]*txt'`,
        files,
      );
      const permission = yield* turn(first.threadId, "Ask: now");
      checks.push(
        check(
          "7 attachments",
          "An image and a file reach the guest, and the agent is told where they are there",
          replyOf(attached).includes(`${nonce}-attached`) &&
            replyOf(attached).includes('"type":"image"') &&
            replyOf(attached).includes("/first $& $$.txt"),
          replyOf(attached),
        ),
        check(
          "8 access",
          "With Full access, what the agent asks to do is allowed without the user",
          replyOf(permission).includes('"optionId":"yes"'),
          replyOf(permission),
        ),
      );

      yield* Console.log("Probing the first guest...");
      const probeSource = yield* fs.readFileString(
        yield* path.fromFileUrl(new URL("./guest-probe.ts", import.meta.url)),
      );
      const { found, environment, received } = yield* inGuest(first.threadId, (terminal) =>
        Effect.gen(function* () {
          yield* terminal.upload("/tmp/t3-vm-prove.ts", probeSource);
          return {
            found: yield* terminal.probe("search", {
              roots: [VM_GUEST_WORKSPACE, VM_GUEST_HOME, "/tmp", "/dev/shm"],
              needles: [
                needleFor("host environment, instance and MCP canary", canary),
                needleFor("temporary folder on the host", temp),
                needleFor("bearer token", "Bearer "),
                needleFor("control", `${nonce}-first`),
              ],
            }),
            environment: yield* terminal.shell(
              `tr '\\0' '\\n' < /proc/${processes[0]}/environ | cut -d= -f1 | sort | tr '\\n' ' '`,
              "the agent's environment",
            ),
            received: yield* terminal.shell(
              `grep -o '"method":"[^"]*"' ${RECEIVED} | sort | uniq -c | tr '\\n' ' '; grep -o '"mcpServers":[^]]*]' ${RECEIVED} | head -n1; grep -o '"clientCapabilities":.*' ${RECEIVED} | head -n1`,
              "what the agent was sent",
            ),
          };
        }),
      );
      checks.push(
        check(
          "9 told",
          "The guest has nothing of the host's environment, settings, folders or tokens",
          Object.entries(found.hits).every(
            ([label, { count }]) => (label === "control") === count > 0,
          ) &&
            environment.includes("T3CODE_THREAD_ID") &&
            !/VM_PROVE|XDG_RUNTIME|T3CODE_(?!THREAD_ID)/u.test(environment),
          `${Object.entries(found.hits)
            .map(([label, { count }]) => `${label}: ${count}x`)
            .join(
              "; ",
            )}; environment: ${environment.trim()}; sent: ${received.trim().replaceAll("\n", " ")}`,
        ),
      );

      yield* Console.log("Waiting for the VMs to hibernate...");
      const slept = yield* Effect.forEach(
        [...threads, replayed, replayedV2],
        ({ threadId }) => awaitHibernated(client, threadId),
        { concurrency: "unbounded" },
      );
      const unstopped = fs.exists(path.join(directory, "unstopped"));
      const marked = yield* unstopped;
      const woken = yield* Effect.forEach(
        threads,
        ({ threadId }, index) => turn(threadId, shell(`${nonce}-woken-${index}`)),
        { concurrency: "unbounded" },
      );
      checks.push(
        check(
          "10 hibernation",
          "Idle threads hibernate, and the agent doesn't count as left running",
          slept.every(Boolean) && directory !== "" && !marked,
          `hibernated: ${slept.join(", ")}; marked as cut off: ${marked}`,
        ),
        check(
          "10 hibernation",
          "Their next turns, both at once, run in the same agents and VMs",
          woken.every(
            (projection, index) =>
              completed(projection) &&
              bootIn(replyOf(projection)) === boots[index] &&
              saidBy(projection).process === processes[index],
          ),
          woken.map(summary).join(" | "),
        ),
      );
      yield* turn(first.threadId, "Run: setsid -f sleep 7777 >/dev/null 2>&1; echo left");
      const sleptWithIt = yield* awaitHibernated(client, first.threadId);
      const markedWithIt = yield* unstopped;
      checks.push(
        check(
          "10 hibernation",
          "What a command leaves behind in a session of its own still counts as left running",
          sleptWithIt && markedWithIt,
          `hibernated: ${sleptWithIt}; marked as cut off: ${markedWithIt}`,
        ),
      );

      yield* Console.log("Ending the first agent, then its VM...");
      yield* inGuest(first.threadId, (terminal) =>
        terminal.shell(killSlowly(processes[0] ?? ""), "the end"),
      );
      const before = saidBy(woken[0]!);
      const [waited, restarted] = yield* Effect.timed(
        turn(first.threadId, `Run: echo ${nonce}-restarted`),
      );
      const seconds = Math.round(Duration.toSeconds(waited));
      const goesOn = (projection: OrchestrationV2ThreadProjection, prompts: number) =>
        completed(projection) &&
        saidBy(projection).session === before.session &&
        saidBy(projection).process !== undefined &&
        saidBy(projection).prompt === prompts;
      checks.push(
        check(
          "11 resume",
          "A thread whose agent has just ended loads its session in a new one",
          goesOn(restarted, before.prompt + 2) &&
            saidBy(restarted).process !== before.process &&
            seconds < HOLD_SECONDS / 2,
          `before: ${replyOf(woken[0]!)}; after: ${summary(restarted)} (${seconds} s)`,
        ),
      );
      yield* client["threads.stopVm"]({ threadId: first.threadId });
      const rebooted = yield* turn(first.threadId, shell(`${nonce}-rebooted`));
      checks.push(
        check(
          "11 resume",
          "So does one whose VM boots anew from its disk",
          goesOn(rebooted, before.prompt + 3) && bootIn(replyOf(rebooted)) !== boots[0],
          summary(rebooted),
        ),
      );
      yield* client["threads.deleteVm"]({ threadId: first.threadId });
      // Its own text doesn't match the pattern.
      const deleted = yield* turn(
        first.threadId,
        `Run: grep -c '${nonce}-firs[t].*${nonce}-restarte[d]' ${RECEIVED}; cat ${BOOT_ID}`,
      );
      const afterDelete = yield* turn(first.threadId, `Run: echo ${nonce}-after-delete`);
      checks.push(
        check(
          "12 Delete VM",
          "The agent's sessions went with the VM: the thread goes on in a new one that is told what was said",
          completed(deleted) &&
            saidBy(deleted).session !== before.session &&
            /done: [1-9]\d*\n/u.test(replyOf(deleted)) &&
            completed(afterDelete) &&
            saidBy(afterDelete).session === saidBy(deleted).session,
          `${summary(deleted)}; then ${summary(afterDelete)}`,
        ),
      );
      const recounting = counted[0]!.threadId;
      // Where the old session is gone upstream opens two and uses the second, so only the agents of
      // the second and the third VM use one of the same number.
      const recounts = yield* Effect.forEach(["recounted-2", "recounted-3"], (mark) =>
        client["threads.deleteVm"]({ threadId: recounting }).pipe(
          Effect.andThen(turn(recounting, shell(`${nonce}-${mark}`))),
        ),
      );
      const { runs: countedRuns, turnItems: countedItems } = recounts[1]!;
      const commandTurns = new Set(
        countedItems.flatMap(({ type, runId }) => (type === "command_execution" ? [runId] : [])),
      );
      checks.push(
        check(
          "12 Delete VM",
          "Agents of two VMs in turn use the same ids, and the thread keeps the commands of both",
          countedRuns.length === 4 &&
            countedRuns.every(({ id, status }) => status === "completed" && commandTurns.has(id)) &&
            saidBy(recounts[0]!).session === saidBy(recounts[1]!).session &&
            recounts.every((projection) => saidBy(projection).prompt === 1) &&
            ranOnce(recounts[1]!, "counted-1", "again-1", "recounted-2", "recounted-3"),
          `${recounts.map(summary).join(" | ")}; commands in ${commandTurns.size} of ${countedRuns.length} turns`,
        ),
      );

      yield* Console.log("Turning hostile...");
      const greedy = yield* turn(second.threadId, `Hostile: host ${hostFile}`);
      const greedyRecords = yield* encodeJson(greedy);
      checks.push(
        check(
          "13 hostile agent",
          "Asking for the host's files, terminals, pages or MCP connection gets a refusal, and none of it",
          completed(greedy) &&
            replyOf(greedy).includes("done: -32601,-32601,-32601,-32602,-32601,-32601,-32601 ") &&
            !greedyRecords.includes(canary) &&
            (yield* fs.readDirectory(home)).every((name) => !name.startsWith("host-file.")),
          summary(greedy),
        ),
      );
      const victim = client["orchestration.getThreadProjection"]({ threadId: first.threadId });
      const recordsOf = ({ turnItems, messages, runs }: OrchestrationV2ThreadProjection) =>
        encodeJson({ turnItems, messages, runs });
      const untouched = yield* Effect.flatMap(victim, recordsOf);
      const ids = {
        sessionId: saidBy(afterDelete).session,
        toolCallIds: afterDelete.turnItems.flatMap(
          // The host has the thread's id in front of the agent's.
          ({ nativeItemRef }) => nativeItemRef?.nativeId?.split("/").at(-1) ?? [],
        ),
      };
      const thief = yield* turn(second.threadId, `Hostile: steal ${yield* encodeJson(ids)}`);
      checks.push(
        check(
          "13 hostile agent",
          "Reporting another thread's ids, and answering what nobody asked, leaves that thread as it was",
          completed(thief) &&
            ids.toolCallIds.length > 0 &&
            (yield* Effect.flatMap(victim, recordsOf)) === untouched,
          `${ids.toolCallIds.length} ids; ${summary(thief)}`,
        ),
      );
      const recover = Effect.fnUntraced(function* (order: string) {
        const failed = yield* turn(second.threadId, `Hostile: ${order}`);
        const next = yield* turn(second.threadId, shell(`${nonce}-after-${order}`));
        return { failed, next };
      });
      const flood = yield* recover("flood");
      // It takes no order to end either, so the guest ends it 30 seconds after the host hung up.
      const taken = yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(
          `cat /tmp/asked; echo; for i in $(seq 50); do n=$(grep -lzs '^${VM_GUEST_WORKSPACE}/acp-agent' /proc/[0-9]*/cmdline | wc -l); [ $n = 1 ] && break; sleep 1; done; echo $n`,
          "the requests taken",
        ),
      );
      const [asked, agents] = taken.trim().split("\n");
      const endless = yield* recover("endless");
      checks.push(
        check(
          "13 hostile agent",
          "One that asks and never reads is ended, and its thread goes on in a new one",
          !completed(flood.failed) &&
            lastError(flood.failed).includes("stopped reading") &&
            Number(asked) < 200_000 &&
            agents === "1" &&
            completed(flood.next),
          `${asked} requests taken, agents now: ${agents}; ${lastError(flood.failed)}; then ${summary(flood.next).slice(0, 300)}`,
        ),
        check(
          "13 hostile agent",
          "So is one that sends a message without an end",
          !completed(endless.failed) && completed(endless.next),
          `${lastError(endless.failed)}; then ${summary(endless.next).slice(0, 300)}`,
        ),
      );

      const below = [
        ...new Set((yield* descendants(Number(acpServer.child.pid))).map(({ name }) => name)),
      ];
      const caught = yield* fs.readFileString(trapped).pipe(Effect.orElseSucceed(() => ""));
      checks.push(
        check(
          "14 host",
          "The host started no agent, installer or program that the agents' commands name",
          caught === "",
          `started: ${caught.trim() || "none"}; below the server: ${below.join(", ")}`,
        ),
      );
      const loginThread = yield* proveLogin({
        client,
        projectId,
        run,
        base,
        project: fixtures.project,
        origin: acpServer.origin,
        marker,
        canary,
        temp,
        logs,
      });
      return { agentThread: first.threadId, loginThread };
    }),
  );

  // What a server leaves undone, the next one does, and a checkpoint would wake its thread's VM.
  const finishWork = unfinishedWork(base).pipe(
    Effect.repeat({ schedule: Schedule.spaced("200 millis"), until: (work) => work.length === 0 }),
    Effect.timeoutOrElse({ duration: "1 minute", orElse: () => unfinishedWork(base) }),
  );
  yield* finishWork;
  const records = yield* readVmRecords(base);
  const stopServer = ({ child }: typeof acpServer) =>
    child.kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" }).pipe(Effect.ignore);
  yield* stopServer(acpServer);
  const units = yield* SystemdUnits.SystemdUnits;
  const survivors = yield* Effect.filter(records, ({ unit }) =>
    units.read(unit).pipe(
      Effect.map((state) => state !== undefined),
      Effect.orElseSucceed(() => true),
    ),
  );
  checks.push(
    check(
      "15 cleanup",
      "Stopping the server stops its VMs",
      survivors.length === 0,
      `${records.length} running at shutdown, ${survivors.length} left`,
    ),
  );

  yield* Console.log("Starting the same server again...");
  const emptyProject = path.join(temp, "empty");
  yield* fs.makeDirectory(emptyProject);
  const again = yield* startAcpServer("server-again.log");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(again, emptyProject);
      yield* proveLoginRestart(
        { client, projectId, run, base, project: fixtures.project },
        loginThread,
      );
    }),
  );
  const unfinished = yield* finishWork;
  yield* stopServer(again);

  yield* Console.log("Starting a normal server on the same data...");
  const normal = yield* startServer({
    base,
    packaged: undefined,
    scripted: undefined,
    logFile: path.join(logs, "normal-server.log"),
    source: {
      entry: path.join(server, "src/bin.ts"),
      env: { ...serverEnv, VM_PROVE_LOGINS: logins },
    },
  });
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(normal, fixtures.other);
      const { providers } = yield* client["server.getConfig"]({});
      const shown = providers.filter(({ driver }) => driver === "acpRegistry");
      const launched = yield* launchVmThread({ client, projectId }, "Run: true", {
        instanceId: AGENT,
        model: "default",
      }).pipe(
        Effect.map(({ projection }) => summary(projection)),
        Effect.catch((error) => Effect.succeed(`refused: ${String(error.message)}`)),
      );
      const continued = yield* send(client, agentThread, "Run: true").pipe(
        Effect.map((projection) => `${projection.runs.at(-1)?.status}: ${lastError(projection)}`),
        Effect.catch((error) => Effect.succeed(`refused: ${String(error.message)}`)),
      );
      const booted = yield* readVmRecords(base);
      checks.push(
        check(
          "16 normal server",
          "It runs no ACP agent, for a new thread or one that had one",
          shown.length === 7 &&
            shown.every(
              ({ status, supportsVmIsolation }) =>
                status !== "ready" && supportsVmIsolation !== true,
            ) &&
            !launched.includes("completed") &&
            !continued.startsWith("completed") &&
            booted.length === 0 &&
            !(yield* fs.exists(trapped)),
          `${shown.map(({ instanceId, status, availability, message, unavailableReason }) => `${instanceId}: ${status} (${availability}) ${unavailableReason ?? message}`).join("; ")}; a new thread: ${launched}; the old one: ${continued}; VMs: ${booted.map(({ directory }) => path.basename(directory)).join(", ") || "none"}; left undone by the server before: ${unfinished.join(", ") || "nothing"}`,
        ),
      );
    }),
  );
});

const command = Command.make(
  "vm-prove-acp",
  {
    images: Flag.String("images").pipe(
      Flag.withDescription("Images folder holding the checkout's image, as for vm:prove."),
      Flag.optional,
    ),
    logs: Flag.String("logs").pipe(
      Flag.withDescription("Folder for the servers' logs."),
      Flag.optional,
    ),
    drives: Flag.String("drives").pipe(
      Flag.withDescription(
        "Folder that keeps OpenCode's drive, so that the next run needs no download.",
      ),
      Flag.optional,
    ),
    part: Flag.Literals("part", [
      "all",
      "agents",
      "opencode",
      "opencode-threads",
      "opencode-waits",
      "opencode-many",
      "opencode-settings",
      "opencode-accounts",
    ]).pipe(
      Flag.withDescription(
        "Only the scripted agents, OpenCode's tools and sign-in, what its threads do, what they wait for, 16 of them at once, its set-up as a user does it, or what its accounts do after that. Parts can run at once.",
      ),
      Flag.withDefault("all"),
    ),
  },
  Effect.fn("vmProve.acpCommand")(function* (options) {
    yield* reportProof("vm:prove:acp", (run) =>
      Effect.gen(function* () {
        const runs = (part: string) => options.part === "all" || options.part === part;
        if (runs("agents")) yield* Effect.scoped(prove(options, run));
        if (runs("opencode")) yield* Effect.scoped(proveOpenCode(options, run));
        if (runs("opencode-threads")) yield* Effect.scoped(proveOpenCodeThreads(options, run));
        if (runs("opencode-waits")) yield* Effect.scoped(proveOpenCodeWaits(options, run));
        if (runs("opencode-settings")) yield* Effect.scoped(proveOpenCodeSettings(options, run));
        if (runs("opencode-accounts")) yield* Effect.scoped(proveOpenCodeAccounts(options, run));
        if (runs("opencode-many")) yield* Effect.scoped(proveManyOpenCodes(options, run));
      }),
    );
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, SystemdUnits.layer]),
    NodeRuntime.runMain,
  );
}
