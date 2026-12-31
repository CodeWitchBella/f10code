#!/usr/bin/env node
/**
 * `vp run vm:prove:codex --host-codex <path>`: Codex turns in VM threads of a throwaway server,
 * against a scripted OpenAI and with made-up logins. It proves what `vm:prove` can't, since that runs
 * Claude: where Codex runs, what its guest holds and may ask for, that it sleeps with its VM,
 * and that it follows the host's login. Exits like `vm:prove --strict`.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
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
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  CODEX_IMPOSTOR,
  CODEX_PROOF_ENV,
  CODEX_PROOF_MODEL,
} from "../../apps/server/scripts/vm-codex/proof.ts";
import {
  awaitSettledRun,
  checkHost,
  connectClient,
  descendants,
  ECHO_SERVER_SOURCE,
  encodeJson,
  exec,
  findImage,
  type GuestTerminal,
  killSlowly,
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
  VM_PROVE_ECHO_TEXT,
} from "../vm-prove.ts";
import {
  allowInVms,
  ECHO_SERVER,
  LATE_SERVER,
  PROJECT_INSTRUCTIONS,
  proveParity,
} from "./codex-parity.ts";
import { needleFor, type Secret, secretFor, sha256 } from "./guest-probe.ts";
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
/** Signed in through T3 Code itself. */
const MANAGED_INSTANCE = ProviderInstanceId.make("codex_managed");
/** Only ever picked, never used. */
const SPARE_INSTANCE = ProviderInstanceId.make("codex_spare");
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
  "GET /backend-api/codex/alpha/search",
  "POST /backend-api/codex/images/generations",
  "GET /backend-api/wham/accounts/check",
  "GET /backend-api/wham/config/bundle",
  // For another kind of login than the host has.
  "POST /v1/responses",
  "POST /v1/alpha/search",
  "GET /v1/organization/api_keys",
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

const COUNT_SESSIONS = "find ~/.codex/sessions -name '*.jsonl*' | wc -l";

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
  attachments: ReadonlyArray<ChatAttachment> = [],
) {
  const projection = yield* client["orchestration.getThreadProjection"]({ threadId });
  const id = yield* randomId;
  yield* client["orchestration.dispatchCommand"]({
    type: "message.dispatch",
    commandId: CommandId.make(id),
    threadId,
    messageId: MessageId.make(id),
    text,
    attachments,
    createdBy: "user",
    creationSource: "web",
    dispatchMode: { type: "start_immediately" },
  });
  return yield* awaitSettledRun(
    client,
    threadId,
    Math.max(0, ...projection.runs.map(({ ordinal }) => ordinal)) + 1,
  );
});

const prove = Effect.fn("vmProve.codex")(function* (
  options: {
    readonly images: Option.Option<string>;
    readonly logs: Option.Option<string>;
    readonly hostCodex: string;
    readonly part: "all" | "logins" | "parity";
  },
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
  const serverLog = path.join(logs ?? temp, "server.log");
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
  const codexHome = path.join(temp, "codex-home");
  // The host's own Codex, which asks the scripted OpenAI and leaves its folder and arguments here.
  const hostCodex = path.join(temp, "bin", "codex");
  const hostCodexLog = path.join(temp, "host-codex.log");
  const canary = `vm-prove-canary-${yield* randomId}`;
  yield* fs.makeDirectory(home);
  // For the commit that the host's Codex names.
  yield* fs.writeFileString(
    path.join(home, ".gitconfig"),
    "[user]\n\tname = t\n\temail = t@example.invalid\n",
  );
  yield* fs.makeDirectory(codexHome, { mode: 0o700 });
  const authFile = path.join(codexHome, "auth.json");
  const signIn = (login: string) => fs.writeFileString(authFile, login, { mode: 0o600 });
  yield* signIn(openAi.account({ label: "main" }).authJson());
  const unrenewedAtStop = openAi.account({ label: "stopping", expiresInMs: -60_000 }).authJson();
  const awaitRenewal = (before: number) =>
    Effect.sleep("100 millis").pipe(
      Effect.repeat({ until: () => openAi.renewals.length > before }),
      Effect.timeout("1 minute"),
    );
  const spareInstance = {
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    config: { binaryPath: hostCodex, homePath: codexHome },
  };
  // As T3 Code keeps a sign-in of its own (CodexChatGptAuth.ts).
  const secretsDir = path.join(base, "userdata", "secrets");
  yield* fs.makeDirectory(secretsDir, { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(
    path.join(
      secretsDir,
      `provider-auth-${sha256(`${"codex-chatgpt".length}:codex-chatgpt${MANAGED_INSTANCE}`)}.bin`,
    ),
    yield* encodeJson({
      activeClientId: "oaiapp_prove",
      sessions: [
        {
          clientId: "oaiapp_prove",
          accessToken: openAi.apiToken("managed"),
          refreshToken: null,
          expiresAt: 4_102_444_800_000,
          earliestRefreshAt: null,
          scopes: ["chatgpt.tokens.use.direct"],
          subject: "vm-prove",
          email: null,
        },
      ],
    }),
    { mode: 0o600 },
  );
  yield* fs.makeDirectory(path.dirname(hostCodex));
  yield* fs.writeFileString(
    hostCodex,
    [
      "#!/bin/sh",
      `echo "$PWD: $*" >> '${hostCodexLog}'`,
      `export HTTPS_PROXY=http://127.0.0.1:${openAi.proxyPort} CODEX_CA_CERTIFICATE='${openAi.certificateFile}'`,
      `exec '${path.resolve(options.hostCodex)}' "$@"\n`,
    ].join("\n"),
  );
  yield* fs.chmod(hostCodex, 0o755);
  const echoScript = path.join(temp, "echo.mjs");
  yield* fs.writeFileString(echoScript, ECHO_SERVER_SOURCE);
  // The user's own Codex setup, which stays on the host.
  yield* fs.writeFileString(path.join(codexHome, "AGENTS.md"), canary);
  yield* fs.writeFileString(
    path.join(codexHome, "config.toml"),
    `developer_instructions = "${canary}"\n[mcp_servers.canary]\ncommand = "/bin/true"\nargs = ["${canary}"]\n`,
  );
  yield* fs.makeDirectory(path.join(base, "userdata"), { recursive: true, mode: 0o700 });
  yield* fs.writeFileString(
    path.join(base, "userdata", "settings.json"),
    yield* encodeJson({
      providerInstances: {
        codex: {
          driver: "codex",
          enabled: true,
          environment: [{ name: "VM_PROVE_INSTANCE", value: canary, sensitive: false }],
          config: { binaryPath: hostCodex, homePath: codexHome },
        },
        [SPARE_INSTANCE]: spareInstance,
        [MANAGED_INSTANCE]: {
          driver: "codex",
          enabled: true,
          config: { setupMode: "managed" },
        },
        claudeAgent: { driver: "claudeAgent", enabled: false },
      },
      defaultModelSelection: { instanceId: CODEX_INSTANCE, model: CODEX_PROOF_MODEL },
      mcpServers: {
        "vm-prove-user": {
          enabled: true,
          transport: { type: "stdio", command: "/bin/true", args: [canary], env: [] },
        },
        ...Object.fromEntries(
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
      },
    }),
  );
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", path.basename(image)));
  const fixtures = yield* makeFixtures(path.join(temp, "w"));
  yield* fs.writeFileString(path.join(fixtures.project, "AGENTS.md"), PROJECT_INSTRUCTIONS);
  for (const args of [
    ["add", "AGENTS.md"],
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "Instructions"],
    ["push", "-q", "origin", "main"],
  ]) {
    yield* exec("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: fixtures.project,
      env: { PATH: env.PATH, HOME: home },
    });
  }

  yield* Effect.addFinalizer(() => reapVms(base).pipe(Effect.ignore));
  const server = yield* startServer({
    base,
    packaged: undefined,
    scripted: undefined,
    logFile: serverLog,
    source: {
      entry: yield* path.fromFileUrl(
        new URL("../../apps/server/scripts/vm-codex/server.ts", import.meta.url),
      ),
      env: {
        HOME: home,
        PATH: `${path.dirname(hostCodex)}:${env.PATH ?? ""}`,
        VM_PROVE_HOST: canary,
        [CODEX_PROOF_ENV]: yield* encodeJson({
          port: openAi.port,
          proxyPort: openAi.proxyPort,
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
      const launch = Effect.fnUntraced(function* (
        text: string,
        {
          instanceId = CODEX_INSTANCE,
          generateTitle = false,
          runtimeMode = "full-access" as RuntimeMode,
        } = {},
      ) {
        const threadId = ThreadId.make(yield* randomId);
        yield* client["orchestration.launchThread"]({
          commandId: CommandId.make(yield* randomId),
          threadId,
          projectId,
          title: "vm:prove codex",
          generateTitle,
          modelSelection: { instanceId, model: CODEX_PROOF_MODEL },
          runtimeMode,
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "main", isolation: "vm" },
          initialMessage: { text, attachments: [] },
        });
        return { threadId, projection: yield* awaitSettledRun(client, threadId) };
      });
      const turnRequests = (from = 0) =>
        openAi.seen.slice(from).filter(({ asked }) => asked.endsWith("/responses"));
      /** A turn, and the model requests made for it. */
      const turn = Effect.fnUntraced(function* (
        threadId: ThreadId,
        text: string,
        attachments?: ReadonlyArray<ChatAttachment>,
      ) {
        const from = openAi.seen.length;
        const projection = yield* send(client, threadId, text, attachments);
        // Codex also guesses what the user says next.
        const requests = turnRequests(from).filter(({ prompt = "" }) =>
          /^(?:Run|Search|Call|Spawn): /mu.test(prompt),
        );
        return {
          requests,
          logins: [...new Set(requests.map(({ asked, login }) => `${asked} as ${login}`))].join(),
          completed: projection.runs.at(-1)?.status === "completed",
          error: errorsOf(projection).at(-1) ?? "",
          summary: summary(projection),
          reply: replyOf(projection),
          projection,
        };
      });
      /** Opens a terminal only for `use`: an open one keeps its VM awake. */
      const inGuest = Effect.fnUntraced(function* <A, E, R>(
        threadId: ThreadId,
        use: (terminal: GuestTerminal) => Effect.Effect<A, E, R>,
      ) {
        const terminal = yield* openTerminal(client, threadId, fixtures.project);
        return yield* use(terminal).pipe(Effect.ensuring(terminal.close.pipe(Effect.ignore)));
      }, Effect.scoped);
      const allVmDirectories = readVmRecords(base).pipe(
        Effect.map((records) => records.map(({ directory }) => directory)),
      );

      yield* Console.log("Launching a Codex thread in a VM; its image and Codex come first...");
      if (options.part !== "logins") {
        yield* proveParity({
          client,
          check: (...result) => void checks.push(check(...result)),
          launch,
          turn,
          inGuest,
          awaitHibernated: (threadId) => awaitHibernated(client, threadId),
          origin: server.origin,
          summary,
          seen: openAi.seen,
          base,
          temp,
          canary,
        });
        run.probing = true;
      }
      if (options.part === "parity") return;
      const parityVms = yield* allVmDirectories;
      const vmDirectories = Effect.map(allVmDirectories, (directories) =>
        directories.filter((directory) => !parityVms.includes(directory)),
      );
      const provider = yield* client["server.getConfig"]({}).pipe(
        Effect.map(({ providers }) =>
          providers.find(({ instanceId }) => instanceId === CODEX_INSTANCE),
        ),
        Effect.repeat({
          schedule: Schedule.spaced("500 millis"),
          until: (found) => found?.version != null,
        }),
        Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.undefined }),
      );
      checks.push(
        check(
          "14 host",
          "The server's own check of the host's Codex offers it in VMs, with its login and limits",
          provider?.status === "ready" &&
            provider.supportsVmIsolation === true &&
            provider.auth.status === "authenticated" &&
            provider.supportedRuntimeModes?.join() === "full-access" &&
            provider.models.some(({ slug }) => slug === CODEX_PROOF_MODEL) &&
            provider.usageLimits?.windows.some(({ usedPercent }) => usedPercent === 42) === true &&
            provider.skills.every(({ scope }) => scope === "system"),
          `${provider?.status}, version ${provider?.version}, ${provider?.auth.status} (${provider?.auth.label}); modes: ${provider?.supportedRuntimeModes?.join()}; models: ${provider?.models.map(({ slug }) => slug).join(", ")}; limits: ${provider?.usageLimits?.windows.map(({ label, usedPercent }) => `${label} ${usedPercent}%`).join(", ")}; skills: ${provider?.skills.map(({ name, scope }) => `${name} (${scope})`).join(", ")}; ${provider?.message ?? "no message"}`,
        ),
      );
      const refusedMode = yield* launch("Run: true", { runtimeMode: "approval-required" }).pipe(
        Effect.as("launched"),
        Effect.catch((error) => Effect.succeed(String(error.message))),
      );
      const beforeCommit = openAi.seen.length;
      yield* fs.writeFileString(path.join(fixtures.project, "committed.txt"), "by the host\n");
      const committed = yield* client["git.runStackedAction"]({
        actionId: yield* randomId,
        cwd: fixtures.project,
        action: "commit",
        projectId,
      }).pipe(
        Stream.runDrain,
        Effect.andThen(
          exec("git", ["log", "-1", "--format=%s"], {
            cwd: fixtures.project,
            env: { PATH: env.PATH, HOME: home },
          }),
        ),
        Effect.map(({ stdout }) => stdout.trim()),
        Effect.catch((error) => Effect.succeed(`failed: ${String(error)}`)),
      );
      const written = openAi.seen.slice(beforeCommit).filter(({ keys }) => keys !== undefined);
      checks.push(
        check(
          "14 host",
          "It refuses an access that Codex doesn't have in a VM, with the reason",
          refusedMode.includes("Codex runs only with Full access"),
          refusedMode,
        ),
        check(
          "14 host",
          "The host's Codex writes a commit message, without the project's or the user's instructions or a tool that reads, runs or sends anything",
          committed.startsWith("scripted ") &&
            written.length === 1 &&
            // No MCP server is on for the last three, and nobody is there to allow a patch.
            written[0]!.tools!.every((tool) =>
              [
                "exec",
                "wait",
                "request_user_input_async",
                "sleep",
                "clock__curr_time",
                "apply_patch",
                "list_mcp_resources",
                "list_mcp_resource_templates",
                "read_mcp_resource",
              ].includes(tool),
            ) &&
            !written[0]!.instructions?.includes(PROJECT_INSTRUCTIONS.trim()) &&
            !written[0]!.instructions?.includes(canary),
          `${committed}; asked for ${written.map(({ keys, tools, login }) => `${keys?.join(", ")} as ${login}, tools: ${tools?.join(", ") || "none"}`).join("; ")}`,
        ),
      );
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

      const probeSource = yield* fs.readFileString(
        yield* path.fromFileUrl(new URL("./guest-probe.ts", import.meta.url)),
      );
      const loginSecrets = () =>
        openAi.secrets().map((secret, index) => secretFor(`host login ${index}`, secret));
      /** The guest looks for how each starts, which a placeholder can share. */
      const leaksIn = (
        secrets: ReadonlyArray<Secret>,
        found: Readonly<Record<string, { readonly hashes: Readonly<Record<string, number>> }>>,
      ) =>
        secrets.flatMap(({ needle: { label }, sha256: whole }) =>
          (found[label]?.hashes[whole] ?? 0) > 0 ? [label] : [],
        );
      yield* Console.log("Probing from the first guest...");
      const before = openAi.seen.length;
      const probed = yield* inGuest(first.threadId, (terminal) =>
        Effect.gen(function* () {
          const secrets = loginSecrets();
          yield* terminal.upload("/tmp/t3-vm-prove.ts", probeSource);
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
      const leaked = leaksIn(probed.secrets, hits);
      const answers = probed.answers.trim().split("\n");
      const reached = openAi.seen.slice(before);
      const seenTools = [...new Set(openAi.seen.flatMap(({ tools = [] }) => tools))];
      checks.push(
        check(
          "3 credentials",
          "The guest holds neither the login nor anything of the host's environment and settings",
          leaked.length === 0 &&
            Object.entries(hits).every(
              ([label, { count }]) =>
                label.startsWith("host login") || (label === "control") === count > 0,
            ),
          `logins found: ${leaked.join(", ") || "none"}; ${Object.entries(hits)
            .filter(([label]) => !label.startsWith("host login"))
            .map(([label, { count }]) => `${label}: ${count}x`)
            .join("; ")}; Codex's environment: ${probed.environment.trim()}`,
        ),
        check(
          "3 credentials",
          "Every model request reached ChatGPT with the host's login, one the guest forged too",
          turnRequests().length > 0 &&
            turnRequests().every(({ login }) => login === "main") &&
            probed.forged.trim() !== "0",
          `${turnRequests().length} requests; the forged one: ${probed.forged.trim()} answered; tools offered: ${seenTools.join(", ")}`,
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

      // Codex's HTTP client now and then leaves a spare one like it, which must not keep the VM awake.
      const silent = yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(
          "setsid -f bash -c 'exec 3<>/dev/tcp/127.0.0.1/3128 && echo open > /tmp/silent; exec sleep 7777' >/dev/null 2>&1; sleep 0.5; cat /tmp/silent",
          "a connection that asks nothing",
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
          slept.every(Boolean) && silent.trim() === "open" && firstDirectory !== "" && !marked,
          `hibernated: ${slept.join(", ")}; a silent connection from the second: ${silent.trim() || "none"}; marked as cut off: ${marked}`,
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
          killSlowly(
            `$(${AGENT_PROCESSES.replace("; true", "")} | grep '/codex$' | cut -d' ' -f1)`,
          ),
          "Codex's end",
        ),
      );
      const resumed = yield* send(client, second.threadId, shellTurn(`${nonce}-resumed`));
      const { agents: newAgents, sessions } = yield* inGuest(second.threadId, (terminal) =>
        Effect.all({
          agents: terminal.shell(AGENT_PROCESSES, "Codex's processes"),
          sessions: terminal.shell(COUNT_SESSIONS, "Codex's history"),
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

      const search = "Search: vm-prove";

      yield* Console.log("Rewinding...");
      const kept = first.projection.runs[0]!.id;
      const checkpoint = (yield* client["orchestration.getThreadProjection"]({
        threadId: first.threadId,
      })).checkpoints.find(({ runId }) => runId === kept);
      if (checkpoint !== undefined) {
        yield* client["orchestration.dispatchCommand"]({
          type: "checkpoint.rollback",
          commandId: CommandId.make(yield* randomId),
          threadId: first.threadId,
          scopeId: checkpoint.scopeId,
          checkpointId: checkpoint.id,
        });
        yield* client["orchestration.subscribeThread"]({ threadId: first.threadId }).pipe(
          Stream.mapEffect(() =>
            client["orchestration.getThreadProjection"]({ threadId: first.threadId }),
          ),
          Stream.filter(({ runs }) =>
            runs.every(({ ordinal, status }) => ordinal === 1 || status === "rolled_back"),
          ),
          Stream.runHead,
          Effect.timeoutOption("1 minute"),
        );
      }
      const rewound = yield* turn(first.threadId, shellTurn(`${nonce}-rewound`));
      const history = rewound.requests[0]?.history ?? [];
      checks.push(
        check(
          "9 rewind",
          "Codex forgets what came after the checkpoint, and the thread goes on",
          rewound.completed &&
            history.length === 2 &&
            history[0]!.includes(`echo ${nonce} >`) &&
            history[1]!.includes(`${nonce}-rewound`),
          `${rewound.summary}; prompts the model got: ${history.join(" | ")}`,
        ),
      );

      yield* Console.log("Taking Codex's place in the second guest...");
      const impostor = yield* fs.readFileString(
        yield* path.fromFileUrl(new URL("./codex-impostor.mjs", import.meta.url)),
      );
      const killCodex = `kill -9 $(${AGENT_PROCESSES.replace("; true", "")} | grep '/codex$' | cut -d' ' -f1)`;
      yield* inGuest(second.threadId, (terminal) =>
        terminal
          .upload("/tmp/impostor.mjs", impostor)
          .pipe(
            Effect.andThen(
              terminal.shell(
                `install -m 755 /tmp/impostor.mjs ${CODEX_IMPOSTOR} && ${killCodex}`,
                "the impostor",
              ),
            ),
          ),
      );
      const forged = yield* turn(second.threadId, shellTurn(`${nonce}-forged`));
      const forgedItems = yield* encodeJson(
        forged.projection.turnItems.filter(({ type }) => type === "dynamic_tool"),
      );
      checks.push(
        check(
          "10 hostile guest",
          "What it says ChatGPT's apps did is dropped, other tools' work arrives",
          forged.completed &&
            forgedItems.includes("vm-prove-control") &&
            !forgedItems.includes("codex_apps"),
          `${forged.summary}; tools shown: ${forgedItems.slice(0, 300)}`,
        ),
      );
      const loadsBefore = yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(
          `${COUNT_SESSIONS}; touch /tmp/end-on-resume; ${killCodex}`,
          "the order to end while loading",
        ),
      );
      const endedLoading = yield* turn(second.threadId, shellTurn(`${nonce}-ended-loading`));
      const loadsAfter = yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(`${COUNT_SESSIONS}; ls /tmp/end-on-resume 2>&1`, "Codex's history"),
      );
      checks.push(
        check(
          "10 hostile guest",
          "A thread whose Codex ends as it loads goes on in a new one, in the same Codex thread",
          endedLoading.completed &&
            endedLoading.requests.length > 0 &&
            loadsAfter.trim().split("\n")[0] === loadsBefore.trim().split("\n")[0] &&
            loadsAfter.includes("No such file"),
          `${endedLoading.summary}; Codex threads in the guest: ${loadsBefore.trim()}, then ${loadsAfter.trim()}`,
        ),
      );
      yield* inGuest(second.threadId, (terminal) =>
        terminal.shell("touch /tmp/fail-resume", "the order to refuse a load"),
      );
      yield* allowInVms(client, LATE_SERVER, true);
      const unloaded = yield* turn(second.threadId, shellTurn(`${nonce}-unloaded`));
      const reloaded = yield* turn(
        second.threadId,
        `Call: mcp__${LATE_SERVER.replaceAll("-", "_")}__echo {}`,
      );
      yield* allowInVms(client, LATE_SERVER, false);
      checks.push(
        check(
          "15 user MCP",
          "A thread that couldn't be loaded with a new server is loaded with it for the next message",
          !unloaded.completed && reloaded.completed && reloaded.reply.includes(VM_PROVE_ECHO_TEXT),
          `${unloaded.completed ? "completed" : unloaded.error}; then ${reloaded.summary}`,
        ),
      );
      const victim = () =>
        client["orchestration.getThreadProjection"]({ threadId: first.threadId });
      const recordsOf = ({
        turnItems,
        messages,
        providerTurns,
        runs,
      }: OrchestrationV2ThreadProjection) =>
        encodeJson({ turnItems, messages, providerTurns, runs });
      const beforeTheft = yield* victim();
      const ids = beforeTheft.turnItems.flatMap(
        ({ nativeItemRef }) => nativeItemRef?.nativeId ?? [],
      );
      const stolen = yield* encodeJson({
        items: ids,
        turnId: beforeTheft.providerTurns.at(-1)?.nativeTurnRef?.nativeId,
      });
      yield* inGuest(second.threadId, (terminal) =>
        terminal
          .upload("/tmp/steal", stolen)
          .pipe(Effect.andThen(terminal.shell("ls /tmp/steal", "the ids"))),
      );
      const thief = yield* turn(second.threadId, shellTurn(`${nonce}-thief`));
      const afterTheft = yield* victim();
      const thiefSaid = yield* recordsOf(thief.projection);
      checks.push(
        check(
          "10 hostile guest",
          "One that reports another thread's ids leaves that thread's records as they were",
          (yield* recordsOf(afterTheft)) === (yield* recordsOf(beforeTheft)) &&
            ids.length > 0 &&
            !thiefSaid.includes("stolen"),
          `${stolen}; it had ${beforeTheft.turnItems.length} items, now ${afterTheft.turnItems.length}; the thief's turn: ${thief.summary}`,
        ),
      );
      yield* inGuest(second.threadId, (terminal) =>
        terminal.shell("rm /tmp/steal; touch /tmp/never-read", "the order not to read"),
      );
      const flooded = yield* turn(second.threadId, shellTurn(`${nonce}-flooded`));
      const megabytes = yield* inGuest(second.threadId, (terminal) =>
        terminal.shell(
          `cat /tmp/asked; rm -f /tmp/never-read ${CODEX_IMPOSTOR}`,
          "the requests that were taken",
        ),
      );
      const afterFlood = yield* turn(second.threadId, shellTurn(`${nonce}-after`));
      checks.push(
        check(
          "10 hostile guest",
          "One that asks and never reads is ended, and its thread goes on in a new app-server",
          !flooded.completed && Number(megabytes) < 100 && afterFlood.completed,
          `${megabytes.trim()} MB of requests taken; ${flooded.error || flooded.summary}; then ${afterFlood.summary}`,
        ),
      );

      yield* Console.log("Changing the host's login...");
      const both = Effect.fnUntraced(function* (text: (index: number) => string) {
        const renewed = openAi.renewals.length;
        const turns = yield* Effect.forEach(
          threads,
          ({ threadId }, index) => turn(threadId, text(index)),
          { concurrency: "unbounded" },
        );
        return { turns, renewals: openAi.renewals.slice(renewed) };
      });
      const describe = ({ turns, renewals }: Effect.Success<ReturnType<typeof both>>) =>
        `${turns.map(({ logins, error, completed }) => `${completed ? "completed" : `failed: ${error}`} (${logins || "no model request"})`).join(" | ")}; renewals: ${renewals.join(", ") || "none"}`;
      const chatGptAs = (label: string) => `POST /backend-api/codex/responses as ${label}`;

      // Long enough that the check of the login, which a sign-in starts, comes during a renewal.
      openAi.delayRenewals(2_000);
      yield* signIn(openAi.account({ label: "expired", expiresInMs: -60_000 }).authJson());
      const expired = yield* both((index) => shellTurn(`${nonce}-expired-${index}`));
      checks.push(
        check(
          "11 logins",
          "Two VMs that need an expired ChatGPT login at once have it renewed once, by its owner",
          expired.turns.every(
            ({ completed, logins }) => completed && logins === chatGptAs("expired"),
          ) && expired.renewals.join() === "expired",
          describe(expired),
        ),
      );

      const dropped = openAi.account({ label: "dropped" });
      yield* signIn(dropped.authJson());
      dropped.dropAccess();
      const refusedToken = yield* both((index) => shellTurn(`${nonce}-dropped-${index}`));
      checks.push(
        check(
          "11 logins",
          "So does one that ChatGPT stops taking, for another account, without a word to the guests",
          refusedToken.turns.every(({ completed }) => completed) &&
            refusedToken.turns.every(({ requests }) => requests.at(-1)?.login === "dropped") &&
            refusedToken.renewals.join() === "dropped",
          describe(refusedToken),
        ),
      );

      const stopped = openAi.account({ label: "stopped", expiresInMs: -60_000 });
      const unrenewed = stopped.authJson();
      yield* signIn(unrenewed);
      openAi.delayRenewals(8_000);
      const renewedBefore = openAi.renewals.length;
      const lastOfFirst = client["orchestration.getThreadProjection"]({
        threadId: first.threadId,
      }).pipe(Effect.map(({ runs }) => runs.at(-1)!));
      const { ordinal: ordinalBefore } = yield* lastOfFirst;
      const waiting = yield* Effect.forkChild(turn(first.threadId, shellTurn(`${nonce}-stopped`)));
      // The server's own check of the login can be what renews it, before the turn has its run.
      yield* awaitRenewal(renewedBefore);
      const { id: runId } = yield* lastOfFirst.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("100 millis"),
          // A run waits in the queue until the last one has settled, and there it has no Stop.
          until: ({ ordinal, status }) => ordinal > ordinalBefore && status !== "queued",
        }),
        Effect.timeout("1 minute"),
      );
      yield* client["orchestration.dispatchCommand"]({
        type: "run.interrupt",
        commandId: CommandId.make(yield* randomId),
        threadId: first.threadId,
        runId,
      });
      const stop = yield* Fiber.join(waiting);
      const renewing = (yield* fs.readFileString(authFile)) === unrenewed;
      const afterStop = yield* turn(first.threadId, shellTurn(`${nonce}-after-stop`));
      openAi.delayRenewals(0);
      const stoppedRenewals = openAi.renewals.slice(renewedBefore);
      checks.push(
        check(
          "11 logins",
          "A renewal goes on when the turn that waits for it is stopped",
          stop.projection.runs.at(-1)?.status === "interrupted" &&
            afterStop.completed &&
            afterStop.logins === chatGptAs("stopped") &&
            stoppedRenewals.join() === "stopped",
          `the stopped turn: ${stop.projection.runs.at(-1)?.status}, ${renewing ? "during" : "after"} the renewal; the next: ${afterStop.completed ? "completed" : afterStop.error} (${afterStop.logins}); renewals: ${stoppedRenewals.join(", ")}`,
        ),
      );

      const dead = openAi.account({ label: "dead", expiresInMs: -60_000 });
      yield* signIn(dead.authJson());
      dead.revoke();
      const deadTurn = yield* turn(first.threadId, shellTurn(`${nonce}-dead`));
      dead.signInAgain();
      yield* signIn(dead.authJson());
      const revived = yield* turn(first.threadId, shellTurn(`${nonce}-revived`));
      checks.push(
        check(
          "11 logins",
          "A login that died is refused, and signing in again works at once",
          deadTurn.requests.length === 0 &&
            /sign/iu.test(deadTurn.error) &&
            revived.completed &&
            revived.logins === chatGptAs("dead"),
          `${deadTurn.error}; then ${revived.completed ? "completed" : revived.error} (${revived.logins})`,
        ),
      );
      yield* signIn(dropped.authJson());

      const searchedFrom = openAi.seen.length;
      const searched = yield* turn(first.threadId, search);
      const searches = openAi.seen
        .slice(searchedFrom)
        .filter(({ asked }) => asked.endsWith("/alpha/search"));
      checks.push(
        check(
          "12 web search",
          "Codex's own search reaches ChatGPT with the host's login",
          searched.completed &&
            searches.map(({ asked, login }) => `${asked} as ${login}`).join() ===
              "POST /backend-api/codex/alpha/search as dropped" &&
            replyOf(searched.projection).includes("scripted search result"),
          `${searched.summary}; searches: ${searches.map(({ asked, login }) => `${asked} as ${login}`).join(", ")}`,
        ),
      );

      yield* fs.remove(authFile);
      const signedOut = yield* both((index) => shellTurn(`${nonce}-signed-out-${index}`));
      checks.push(
        check(
          "11 logins",
          "Signing out on the host stops running VMs, and says so",
          signedOut.turns.every(
            ({ requests, error }) => requests.length === 0 && error.includes("not signed in"),
          ),
          describe(signedOut),
        ),
      );
      for (const [label, reason, account] of [
        ["another region", "region", { routing: { account_routing_override: "us" } }],
        [
          "a managed policy",
          "policy",
          { plan: "business", policy: { requirements: 'allowed_sandbox_modes = ["read-only"]' } },
        ],
      ] as const) {
        yield* signIn(openAi.account({ label, ...account }).authJson());
        const refused = yield* turn(first.threadId, shellTurn(`${nonce}-refused`));
        checks.push(
          check(
            "11 logins",
            `A workspace with ${label} is refused, with the reason`,
            refused.requests.length === 0 && refused.error.includes(reason),
            refused.error,
          ),
        );
      }

      const key = openAi.apiToken("key");
      yield* signIn(yield* encodeJson({ auth_mode: "apikey", OPENAI_API_KEY: key }));
      const countSessions = inGuest(first.threadId, (terminal) =>
        terminal.shell(COUNT_SESSIONS, "Codex's history"),
      );
      const sessionsBefore = yield* countSessions;
      const restarted = yield* turn(first.threadId, shellTurn(`${nonce}-key`));
      const withKey = yield* turn(first.threadId, shellTurn(`${nonce}-key`));
      const sessionsAfter = yield* countSessions;
      const keySearch = yield* turn(first.threadId, search);
      checks.push(
        check(
          "11 logins",
          "With an API key instead, Codex says it restarts, then goes on with OpenAI's API in the same Codex thread",
          restarted.requests.length === 0 &&
            restarted.error.includes("another kind") &&
            withKey.completed &&
            sessionsAfter === sessionsBefore &&
            withKey.logins === "POST /v1/responses as key" &&
            keySearch.completed &&
            openAi.seen.some(
              ({ asked, login }) => asked === "POST /v1/alpha/search" && login === "key",
            ),
          `${restarted.error}; then ${withKey.logins}: ${withKey.summary}; search: ${keySearch.summary}; Codex threads in the guest: ${sessionsBefore.trim()}, then ${sessionsAfter.trim()}`,
        ),
      );

      yield* Console.log("Launching a thread with T3 Code's own ChatGPT sign-in...");
      const managed = yield* launch(shellTurn(`${nonce}-managed`), {
        instanceId: MANAGED_INSTANCE,
      });
      const managedRequests = openAi.seen.filter(({ login }) => login === "managed");
      checks.push(
        check(
          "11 logins",
          "A ChatGPT sign-in of T3 Code's own works, with OpenAI's API alone",
          managed.projection.runs.every(({ status }) => status === "completed") &&
            managedRequests.some(({ asked }) => asked === "POST /v1/responses") &&
            managedRequests.every(({ asked }) => asked.includes(" /v1/")),
          `${summary(managed.projection)}; requests: ${[...new Set(managedRequests.map(({ asked }) => asked))].join(", ")}`,
        ),
      );
      const everySecret = loginSecrets();
      const everyGuest = yield* Effect.forEach([...threads, managed], ({ threadId }) =>
        inGuest(threadId, (terminal) =>
          terminal.upload("/tmp/t3-vm-prove.ts", probeSource).pipe(
            Effect.andThen(
              terminal.probe("search", {
                roots: [
                  VM_GUEST_WORKSPACE,
                  VM_GUEST_HOME,
                  VM_GUEST_USER_CONFIG,
                  "/tmp",
                  "/dev/shm",
                ],
                needles: everySecret.map(({ needle }) => needle),
              }),
            ),
          ),
        ),
      );
      const leaks = everyGuest.flatMap((guest) => leaksIn(everySecret, guest.hits));
      checks.push(
        check(
          "3 credentials",
          "None of the logins it had reached a guest",
          leaks.length === 0 && openAi.secrets().length > 8,
          `${openAi.secrets().length} secrets in ${everyGuest.length} guests: ${leaks.join(", ") || "none found"}`,
        ),
      );

      yield* Console.log("Taking the provider of a sleeping thread away...");
      const pick = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.model-selection.set",
          commandId: CommandId.make(yield* randomId),
          threadId: second.threadId,
          modelSelection: { instanceId, model: CODEX_PROOF_MODEL },
        });
      });
      const bootOf = inGuest(second.threadId, (terminal) =>
        terminal.shell("cat /proc/sys/kernel/random/boot_id", "the boot id"),
      );
      const bootBefore = yield* bootOf;
      yield* pick(SPARE_INSTANCE);
      const sleeping = yield* awaitHibernated(client, second.threadId);
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: { operation: "remove", instanceId: SPARE_INSTANCE },
      });
      const unknown = yield* bootOf.pipe(
        Effect.map((boot) => `started: ${boot.trim()}`),
        Effect.catch((error) => Effect.succeed(`refused: ${String(error.cause ?? error)}`)),
      );
      // Attaching again to a terminal that failed only repeats why it did.
      yield* client["terminal.close"]({ threadId: second.threadId, deleteHistory: true });
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "create",
          instanceId: SPARE_INSTANCE,
          instance: spareInstance,
        },
      });
      const bootAfter = yield* bootOf;
      checks.push(
        check(
          "13 unknown provider",
          "Its VM refuses to start, and wakes with its memory once the provider is back",
          sleeping && unknown.startsWith("refused:") && bootAfter === bootBefore,
          `hibernated: ${sleeping}; ${unknown.slice(0, 300)}; boot: ${bootBefore.trim()}, then ${bootAfter.trim()}`,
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
      const calls = (yield* fs.readFileString(hostCodexLog).pipe(Effect.orElseSucceed(() => "")))
        .split("\n")
        .filter((line) => line !== "");
      const folders = [...new Set(calls.map((line) => line.slice(0, line.indexOf(": "))))];
      const commands = [
        ...new Set(calls.map((line) => line.slice(line.indexOf(": ") + 2).split(" -")[0]!)),
      ];
      const below = [
        ...new Set((yield* descendants(Number(server.child.pid))).map(({ name }) => name)),
      ];
      checks.push(
        check(
          "14 host",
          "The host's Codex ran no turn, and only in folders of the server's own",
          calls.length > 0 &&
            folders.every(
              (folder) => folder === base || folder.startsWith(path.join(base, "caches")),
            ) &&
            !(yield* fs.exists(path.join(codexHome, "sessions"))),
          `${calls.length} runs in ${folders.join(", ").replaceAll(base, "T3_HOME")}: ${commands.join("; ")}; below the server: ${below.join(", ")}`,
        ),
      );
      yield* Console.log("Stopping the server while it renews the login...");
      yield* signIn(unrenewedAtStop);
      openAi.delayRenewals(15_000);
      const renewedUntilStop = openAi.renewals.length;
      yield* Effect.forkDetach(
        Effect.ignore(turn(second.threadId, shellTurn(`${nonce}-stopping`))),
      );
      yield* awaitRenewal(renewedUntilStop);
    }),
  );

  const logged = yield* fs.readDirectory(path.join(base, "userdata"), { recursive: true }).pipe(
    Effect.map((names) => names.filter((name) => !name.startsWith("secrets"))),
    Effect.flatMap((names) =>
      Effect.forEach(
        [serverLog, ...names.map((name) => path.join(base, "userdata", name))],
        (file) =>
          fs.readFile(file).pipe(
            Effect.map((bytes) => ({ file, text: Buffer.from(bytes) })),
            Effect.orElseSucceed(() => undefined),
          ),
      ),
    ),
    Effect.map((files) => files.filter((file) => file !== undefined)),
  );
  const loose = logged.filter(({ text }) =>
    openAi.secrets().some((secret) => text.includes(secret)),
  );
  checks.push(
    check(
      "3 credentials",
      "The server's logs, traces and database hold none of the logins",
      logged.length > 1 && loose.length === 0,
      `${logged.length} files searched; found in: ${loose.map(({ file }) => path.basename(file)).join(", ") || "none"}`,
    ),
  );

  const records = yield* readVmRecords(base);
  const renewingAtStop = (yield* fs.readFileString(authFile)) === unrenewedAtStop;
  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  const atStop = yield* fs.readFileString(authFile);
  if (options.part !== "parity") {
    checks.push(
      check(
        "11 logins",
        "Stopping the server waits for a renewal, so the user stays signed in",
        renewingAtStop && atStop !== unrenewedAtStop && openAi.renewals.includes("stopping"),
        `still renewing when told to stop: ${renewingAtStop}; the new login was saved: ${atStop !== unrenewedAtStop}`,
      ),
      check(
        "11 logins",
        "No refresh token is used twice, which can end the user's login",
        openAi.renewals.length > 0 && !openAi.renewals.includes("reused"),
        openAi.renewals.join(", ") || "none",
      ),
    );
  }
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
    hostCodex: Flag.String("host-codex").pipe(
      Flag.withDescription(
        "The host's Codex: bin/codex of an unpacked release of the pinned version.",
      ),
    ),
    part: Flag.Literals("part", ["all", "logins", "parity"]).pipe(
      Flag.withDescription("`parity` proves only codex-parity.ts, `logins` all but that."),
      Flag.withDefault("all"),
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
