/**
 * The part of `vm:prove:acp` for OpenCode as a user sets it up: found, downloaded, added, signed in and
 * out and removed through the server's own RPCs, from an empty home. Every vendor is scripted.
 * One part is a first set-up, the other what accounts do after that.
 */
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import { ensurePinnedFile } from "@t3tools/host-files/pinned";
import { OPENCODE_ARCHIVE } from "@t3tools/vm-firecracker/opencode";
import { loginVmId } from "@t3tools/vm-firecracker/runtime";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { openCodeDrive } from "../../apps/server/src/orchestration-v2/Adapters/AcpVmOpenCode.ts";
import {
  descendants,
  encodeJson,
  exec,
  randomId,
  readVmRecords,
  type T3Client,
} from "../vm-prove.ts";
import { makeScriptedGitHub } from "./acp-copilot.ts";
import {
  AT_LOGIN,
  MODEL_HOST,
  type OpenCodeProofOptions,
  setUpOpenCode,
} from "./opencode-server.ts";
import {
  check,
  errorsOf,
  launchVmThread,
  openClient,
  openProject,
  type ProofRun,
  replyOf,
  send,
  summary,
} from "./turns.ts";

const SET_UP = "22 OpenCode's set-up";
const ACCOUNTS = "23 OpenCode's accounts";
const FIRST = ProviderInstanceId.make("acp_first");
const SECOND = ProviderInstanceId.make("acp_second");
const OTHER_AGENT = ProviderInstanceId.make("acp_other");
const COMMAND = ProviderInstanceId.make("acp_command");
const COPILOT_MODEL = "github-copilot/gpt-6-luna";
const HOSTS = [
  "github.com",
  "api.github.com",
  "api.githubcopilot.com",
  "openrouter.ai",
  "opencode.ai",
];
const FREE_MODELS = /^opencode\//u;
/** Programs that the host must not start. */
const TRAPPED = ["opencode", "node", "npm", "npx", "uvx", "bun"];
/** What runs in the login VM beside the processes of the VM itself, one in each line. */
const LOOK = `for p in /proc/[0-9]*; do
  case "$(tr '\\0' ' ' < $p/cmdline 2>/dev/null)" in
    */opt/claude/opencode*) echo "$(ps -o tty= -p \${p#/proc/}) $(tr '\\0' ' ' < $p/cmdline)" ;;
  esac
done
ps -eo tty=,args= | grep '^pts' | sed 's/^/terminal: /'
ls /tmp/vm-prove-typed 2>/dev/null; cat /proc/sys/kernel/random/boot_id`;

// A disk is mostly holes: grep alone reads them for a minute with `-a`, and can miss what is behind them
// without. What tar sends has none.
const FILES_WITH = `find "\${@:2}" -type f -print0 | while IFS= read -r -d '' file; do
  tar -cSf - -- "$file" 2>/dev/null | grep -qaF -e "$1" && printf '%s\\n' "$file"
done`;

/** OpenCode's own processes in what `LOOK` prints. */
const programs = (look: string) =>
  look
    .split("\n")
    .filter((line) => /^\S+ +\/opt\/claude\/opencode /u.test(line))
    .toSorted()
    .join(" | ");

type AuthPhase = ProviderAuthState["phase"];

const instance = (config: object) => ({
  driver: ProviderDriverKind.make("acpRegistry"),
  enabled: true,
  config,
});
const openCode = (more: object = {}) =>
  instance({ source: "registry", agentId: "opencode", ...more });

/** A server with nothing set up, its scripted vendors, and what a user does with a client of it. */
const setUp = Effect.fn("vmProve.setUpOpenCodeSettings")(function* (
  options: OpenCodeProofOptions,
  run: ProofRun,
  probe: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const nonce = yield* randomId;
  const secrets = {
    first: `gho_first${nonce.replaceAll("-", "")}`,
    second: `gho_second${nonce.replaceAll("-", "")}`,
    again: `gho_again${nonce.replaceAll("-", "")}`,
    key: `sk-or-v1-key${nonce.replaceAll("-", "")}`,
  };
  const gitHub = { token: secrets.first, allowed: false };
  const answer = makeScriptedGitHub(
    () => gitHub.token,
    () => gitHub.allowed,
  );
  const hosts: Array<string> = [];
  const proof = yield* setUpOpenCode(options, {
    name,
    instances: {},
    settings: () => ({}),
    projectFiles: {},
    hosts: HOSTS,
    other: async (request) => {
      const host = request.headers.host ?? "";
      hosts.push(`${host}${request.url}`);
      const body =
        host.endsWith("github.com") || host.endsWith("githubcopilot.com")
          ? answer(request.url ?? "")
          : undefined;
      return body === undefined ? undefined : { body };
    },
  });
  const { base, temp, logs } = proof;
  const push = (name: string, ok: boolean, detail: string) =>
    Effect.sync(() => void run.checks.push(check(probe, name, ok, detail)));

  const downloads = path.join(temp, "downloads");
  yield* fs.makeDirectory(downloads);
  // What servers then download: a fault of the network in here is tried again, and one in a check isn't.
  yield* ensurePinnedFile(
    path.join(downloads, "opencode.tar.gz"),
    OPENCODE_ARCHIVE,
    () => Effect.void,
  ).pipe(Effect.provide([FetchHttpClient.layer, NodeCrypto.layer]));
  const download = (mode: string) => fs.writeFileString(path.join(downloads, "mode"), mode);
  const bin = path.join(temp, "bin");
  const trapped = path.join(temp, "trapped");
  yield* fs.makeDirectory(bin);
  for (const name of TRAPPED) {
    yield* fs.writeFileString(
      path.join(bin, name),
      `#!/bin/sh\necho "${name} $*" >> '${trapped}'\nexit 1\n`,
      { mode: 0o755 },
    );
  }
  const start = (log: string) =>
    proof.start(log, {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      VM_PROVE_DOWNLOADS: downloads,
      VM_PROVE_REPORTING: AT_LOGIN,
      VM_PROVE_REPORT_HOST: MODEL_HOST,
    });
  const loginRecord = (id: ProviderInstanceId) => proof.recordOf(loginVmId(id));
  const loginVmEnds = (id: ProviderInstanceId) =>
    loginRecord(id).pipe(
      Effect.repeat({
        schedule: Schedule.spaced("500 millis"),
        until: (record) => record === undefined,
      }),
      Effect.as(true),
      Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.succeed(false) }),
    );
  /** Files below the server's folder with each text in them: VMs' disks and memory, database and logs. */
  const filesWith = (...texts: ReadonlyArray<string>) =>
    Effect.forEach(
      texts,
      (text) =>
        exec("/bin/bash", ["-c", FILES_WITH, "bash", text, base, logs], {
          env: { PATH: "/usr/bin:/bin" },
        }).pipe(
          Effect.map(({ stdout }) =>
            stdout
              .split("\n")
              .filter((file) => file !== "")
              .map((file) => file.replace(`${base}/`, "")),
          ),
        ),
      { concurrency: "unbounded" },
    );

  /** What a user does with the client at hand. */
  const userOf = (client: T3Client) => {
    const providerOf = (id: ProviderInstanceId) =>
      client["server.getConfig"]({}).pipe(
        Effect.map(({ providers }) => providers.find(({ instanceId }) => instanceId === id)),
      );
    const providerWhen = (
      id: ProviderInstanceId,
      until: (found: NonNullable<Effect.Success<ReturnType<typeof providerOf>>>) => boolean,
      duration: Duration.Input = "1 minute",
    ) =>
      providerOf(id).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("500 millis"),
          until: (found) => found !== undefined && until(found),
        }),
        Effect.timeoutOrElse({ duration, orElse: () => providerOf(id) }),
      );
    const save = (instanceId: ProviderInstanceId, config: ReturnType<typeof instance>) =>
      client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: { operation: "upsert", instanceId, instance: config },
      });
    const authWhen = (
      instanceId: ProviderInstanceId,
      until: (state: ProviderAuthState) => boolean,
      duration: Duration.Input = "3 minutes",
    ) =>
      client["provider.auth.subscribe"]({ instanceId }).pipe(
        Stream.filter(until),
        Stream.runHead,
        Effect.timeoutOrElse({ duration, orElse: () => Effect.succeedNone }),
        Effect.map(Option.getOrUndefined),
      );
    const textOf = (state: ProviderAuthState | undefined) =>
      state?.interaction?.type === "terminal"
        ? state.interaction.output.replace(/\u001B\[[0-9;?]*[A-Za-z]/gu, "")
        : "";
    /** Starts a sign-in, and waits until its terminal shows `text`. */
    const begin = Effect.fnUntraced(function* (
      instanceId: ProviderInstanceId,
      methodId: string,
      text: string,
    ) {
      const { flowId } = yield* client["provider.auth.start"]({ instanceId, methodId });
      const shown = yield* authWhen(
        instanceId,
        (state) =>
          state.flowId === flowId && (textOf(state).includes(text) || state.phase === "failed"),
      );
      return { flowId: flowId ?? "", shown: textOf(shown), phase: shown?.phase, state: shown };
    });
    const type = (instanceId: ProviderInstanceId, flowId: string, data: string) =>
      client["provider.auth.respond"]({
        instanceId,
        flowId,
        interactionId: "terminal",
        response: { type: "terminal", data },
      });
    const ended = (instanceId: ProviderInstanceId, duration?: Duration.Input) =>
      authWhen(
        instanceId,
        ({ phase }) => (["succeeded", "failed", "cancelled"] as Array<AuthPhase>).includes(phase),
        duration,
      );
    /** As an open client does all the time. */
    const stays = (instanceId: ProviderInstanceId) =>
      client["provider.auth.subscribe"]({ instanceId }).pipe(
        Stream.runDrain,
        Effect.ignore,
        Effect.forkScoped({ startImmediately: true }),
      );
    return { providerOf, providerWhen, save, authWhen, begin, type, ended, stays };
  };

  const refusal = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.as("allowed"),
      Effect.catch((error) => Effect.succeed(String(error.message))),
    );
  const drives = path.join(base, "vm", "opencode");
  return {
    proof,
    secrets,
    gitHub,
    hosts,
    push,
    download,
    drives,
    trapped,
    start,
    loginRecord,
    loginVmEnds,
    filesWith,
    userOf,
    refusal,
  };
});

export const proveOpenCodeSettings = Effect.fn("vmProve.openCodeSettings")(function* (
  options: OpenCodeProofOptions,
  run: ProofRun,
) {
  const fs = yield* FileSystem.FileSystem;
  const {
    proof,
    secrets,
    gitHub,
    push,
    download,
    drives,
    start,
    loginVmEnds,
    filesWith,
    userOf,
    refusal,
  } = yield* setUp(options, run, SET_UP, "opencode-settings");
  const { base } = proof;

  yield* download("offline");
  const server = yield* start("opencode-settings-server.log");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const project = yield* openProject(server, proof.fixtures.project);
      const { client } = project;
      const user = userOf(client);
      const launch = (text: string, instanceId = FIRST, model = COPILOT_MODEL) =>
        launchVmThread(project, text, { instanceId, model });
      const all = yield* client["server.searchAcpRegistry"]({ query: "" });
      const found = yield* client["server.searchAcpRegistry"]({ query: "open" });
      const none = yield* client["server.searchAcpRegistry"]({ query: "gemini" });
      const unknown = yield* refusal(
        client["server.prepareAcpRegistryAgent"]({ agentId: "gemini" }),
      );
      yield* push(
        "The registry offers OpenCode in our version, and no agent without a recipe",
        all.agents.length === 1 &&
          found.agents[0]?.id === "opencode" &&
          none.agents.length === 0 &&
          unknown.includes("can't run this agent in a VM"),
        `${all.agents.map(({ id, version }) => `${id} ${version}`).join()}; another: ${unknown}`,
      );

      const prepare = client["server.prepareAcpRegistryAgent"]({ agentId: "opencode" });
      const offline = yield* refusal(prepare);
      yield* download("wrong");
      const wrong = yield* refusal(prepare);
      const made = fs.readDirectory(drives).pipe(
        Effect.map((names) => names.filter((name) => name.endsWith(".sqfs"))),
        Effect.orElseSucceed((): Array<string> => []),
      );
      const afterWrong = yield* made;
      yield* download("");
      yield* Console.log("Downloading OpenCode...");
      const prepared = yield* prepare;
      yield* push(
        "A download that fails or isn't OpenCode's says so, and works when it is tried again",
        offline.includes("could not download") &&
          wrong.includes("checksum") &&
          afterWrong.length === 0 &&
          prepared.version === "2.7.0" &&
          (yield* made).length === 1,
        `no network: ${offline}; another file: ${wrong}; then ${prepared.version}`,
      );

      // What an instance's settings name must not start anywhere.
      const named = { commandPath: "/bin/sh", commandArgs: ["-c", "touch /tmp/vm-prove-typed"] };
      yield* user.save(FIRST, openCode({ ...named, distribution: "npx" }));
      yield* user.save(OTHER_AGENT, instance({ source: "registry", agentId: "gemini", ...named }));
      yield* user.save(COMMAND, instance({ source: "local", ...named }));
      const signedOut = yield* user.providerWhen(
        FIRST,
        ({ auth }) => auth.status === "unauthenticated",
      );
      const closed = [
        yield* user.providerWhen(OTHER_AGENT, ({ status }) => status === "error"),
        yield* user.providerWhen(COMMAND, ({ status }) => status === "error"),
      ];
      const refusals = [
        yield* refusal(launch("hi")),
        yield* refusal(launch("hi", OTHER_AGENT)),
        yield* refusal(launch("hi", COMMAND)),
      ];
      yield* push(
        "A signed-out OpenCode, another agent and a command of one's own start no VM and say why",
        signedOut?.installed === true &&
          signedOut.version === "2.7.0" &&
          signedOut.setup?.canAuthenticate === true &&
          refusals[0]!.includes("Sign in to") &&
          closed.every((provider) => provider?.supportsVmIsolation !== true) &&
          refusals.every((text) => text.includes("is not ready")) &&
          (yield* readVmRecords(base)).length === 0,
        refusals.join("; "),
      );

      yield* Console.log("Signing in to a scripted GitHub...");
      const methods = yield* user.authWhen(FIRST, ({ methods }) => (methods?.length ?? 0) > 0);
      const first = yield* user.begin(FIRST, "github-copilot", "DRY0-RUN0");
      run.probing = true;
      yield* client["provider.auth.cancel"]({ instanceId: FIRST, flowId: first.flowId });
      const cancelled = yield* user.ended(FIRST);
      const gone = yield* loginVmEnds(FIRST);
      yield* push(
        "A sign-in shows OpenCode's own words, and cancelling it ends its VM",
        first.shown.includes("https://github.com/login/device") &&
          cancelled?.phase === "cancelled" &&
          gone &&
          (yield* user.providerOf(FIRST))?.auth.status === "unauthenticated",
        `offered: ${methods?.methods?.map(({ name }) => name).join(", ")}; showed: ${first.shown.replace(/\s+/gu, " ").slice(0, 300)}; then ${cancelled?.phase}, its VM ended: ${gone}`,
      );

      yield* user.begin(FIRST, "github-copilot", "DRY0-RUN0");
      yield* proof.stopVm(loginVmId(FIRST));
      const died = yield* user.ended(FIRST);
      yield* push(
        "A login VM that dies ends the sign-in",
        died?.phase === "failed" && (died.message?.includes("Try again") ?? false),
        `${died?.phase}: ${died?.message}`,
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const leaving = userOf(yield* openClient(server));
          yield* leaving.begin(FIRST, "github-copilot", "DRY0-RUN0");
        }),
      );
      const [waited, left] = yield* Effect.timed(
        user.authWhen(FIRST, ({ phase }) => phase === "cancelled", "90 seconds"),
      );
      yield* push(
        "A sign-in whose client has gone ends",
        left?.phase === "cancelled" &&
          Duration.toSeconds(waited) > 25 &&
          (yield* loginVmEnds(FIRST)),
        `${left?.phase} after ${Math.round(Duration.toSeconds(waited))} s`,
      );

      yield* user.stays(FIRST);
      gitHub.allowed = true;
      const late = yield* user.begin(FIRST, "github-copilot", "DRY0-RUN0");
      const checking = yield* user.authWhen(FIRST, ({ phase }) => phase !== "waiting");
      yield* client["provider.auth.cancel"]({ instanceId: FIRST, flowId: late.flowId }).pipe(
        Effect.ignore,
      );
      const shown = yield* user.providerWhen(FIRST, ({ auth }) => auth.status === "authenticated");
      yield* client["server.logoutAcpRegistry"]({ instanceId: FIRST });
      const out = yield* user.providerWhen(FIRST, ({ auth }) => auth.status === "unauthenticated");
      const leftOver = (yield* filesWith(secrets.first)).flat();
      yield* push(
        "A sign-in that is cancelled while it is checked is shown, and can be signed out of",
        checking?.phase === "verifying" &&
          shown?.auth.canLogout === true &&
          out?.auth.status === "unauthenticated" &&
          leftOver.length === 0,
        `cancelled while ${checking?.phase}; then ${shown?.auth.status} ${shown?.auth.label}; signed out: ${out?.auth.status}; files with the token: ${leftOver.join(", ") || "none"}`,
      );

      const copilot = yield* user.begin(FIRST, "github-copilot", "DRY0-RUN0");
      const signedIn = yield* user.ended(FIRST);
      const ready = yield* user.providerWhen(FIRST, ({ models }) => models.length > 1);
      const noThreadYet = yield* loginVmEnds(FIRST);
      yield* push(
        "Signed in to Copilot, it lists the account's models before any thread, and its VM rests",
        copilot.phase === "waiting" &&
          signedIn?.phase === "succeeded" &&
          ready?.auth.status === "authenticated" &&
          ready.auth.label === "GitHub Copilot" &&
          ready.supportsVmIsolation === true &&
          ready.models.some(({ slug }) => slug === COPILOT_MODEL) &&
          !ready.models.some(({ slug }) => FREE_MODELS.test(slug)) &&
          noThreadYet,
        `${signedIn?.phase} ${signedIn?.message}; ${ready?.auth.label}; ${ready?.models.map(({ slug }) => slug).join(", ")}; its VM rests: ${noThreadYet}`,
      );

      yield* Console.log("Starting a thread, and a sign-in beside its turn...");
      const firstTurn = yield* launch("remember the word marzipan");
      const working = yield* Effect.forkScoped(send(client, firstTurn.threadId, "SAY: 75"));
      yield* Effect.sleep("3 seconds");
      const before = yield* proof.atLogin(LOOK);
      const typed = yield* user.begin(FIRST, "openrouter-key", "API key");
      // Ctrl-Z, Ctrl-\, an arrow key, and what a shell would take for commands.
      for (const keys of ["\u001A", "\u001B[A", "$(touch /tmp/vm-prove-typed)", "\u001A"]) {
        yield* user.type(FIRST, typed.flowId, keys);
      }
      yield* user.type(
        FIRST,
        typed.flowId,
        "!touch /tmp/vm-prove-typed;`touch /tmp/vm-prove-typed`",
      );
      yield* Effect.sleep("2 seconds");
      const beside = yield* proof.atLogin(LOOK);
      yield* user.type(FIRST, typed.flowId, "\u0003");
      const interrupted = yield* user.ended(FIRST);
      yield* Effect.sleep("3 seconds");
      const afterwards = yield* proof.atLogin(LOOK);
      const terminals = beside.split("\n").filter((line) => line.startsWith("terminal: "));
      yield* push(
        "What is typed starts nothing: only OpenCode is at the terminal, and Ctrl-C ends it whole",
        typed.phase === "waiting" &&
          terminals.length > 0 &&
          terminals.every((line) => /^terminal: \S+ +\/opt\/claude\/opencode /u.test(line)) &&
          !`${beside}${afterwards}`.includes("vm-prove-typed\n") &&
          interrupted?.phase === "failed" &&
          !afterwards.includes("terminal: ") &&
          // The running agent has a server of its own.
          programs(afterwards) === programs(before),
        `at the terminal: ${terminals.join(" | ")}; then ${interrupted?.phase}; left: ${programs(afterwards)}; before: ${programs(before)}`,
      );

      const key = yield* user.begin(FIRST, "openrouter-key", "API key");
      yield* user.type(FIRST, key.flowId, `${secrets.key}\r`);
      const saved = yield* user.ended(FIRST);
      const both = yield* user.providerWhen(FIRST, ({ models }) =>
        models.some(({ slug }) => slug.startsWith("openrouter/")),
      );
      const worked = yield* Fiber.join(working);
      const openRouter = both?.models.find(({ slug }) => slug.startsWith("openrouter/"))?.slug;
      yield* push(
        "An API key is added beside a turn, which goes on",
        saved?.phase === "succeeded" &&
          both?.auth.label?.includes("OpenRouter") === true &&
          openRouter !== undefined &&
          worked.runs.at(-1)?.status === "completed" &&
          replyOf(worked).includes("word"),
        `${saved?.phase}; ${both?.auth.label}; ${both?.models.length} models, ${(yield* encodeJson(both?.models)).length} bytes of JSON; the turn: ${worked.runs.at(-1)?.status}`,
      );
      const withKey = yield* proof.asked(launch("hi", FIRST, openRouter));
      yield* push(
        "The next turn uses the key",
        withKey.result.projection.runs.at(-1)?.status === "completed" &&
          withKey.requests.some(({ authorization }) => authorization === `Bearer ${secrets.key}`),
        `${summary(withKey.result.projection)}; asked ${withKey.requests.length} times, with the key: ${withKey.requests.some(({ authorization }) => authorization.includes(secrets.key))}`,
      );

      const reached = yield* Effect.scoped(
        Effect.gen(function* () {
          const turn = yield* Effect.forkScoped(send(client, firstTurn.threadId, "SAY: 20"));
          yield* Effect.sleep("4 seconds");
          const answers = yield* proof.atLogin(
            `for host in api.githubcopilot.com openrouter.ai opencode.ai models.opencode.ai example.com; do echo "$host $(curl -s -o /dev/null -w '%{http_connect}' --max-time 10 https://$host/)"; done`,
          );
          yield* Fiber.join(turn);
          return answers;
        }),
      );
      yield* push(
        "The login VM reaches the hosts of the sign-ins and no others",
        /api\.githubcopilot\.com 200/u.test(reached) &&
          /openrouter\.ai 200/u.test(reached) &&
          !/(?:opencode\.ai|example\.com) 200/u.test(reached),
        reached.trim().replaceAll("\n", ", "),
      );
    }),
  );
});

export const proveOpenCodeAccounts = Effect.fn("vmProve.openCodeAccounts")(function* (
  options: OpenCodeProofOptions,
  run: ProofRun,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {
    proof,
    secrets,
    gitHub,
    hosts,
    push,
    drives,
    trapped,
    start,
    loginRecord,
    filesWith,
    userOf,
    refusal,
  } = yield* setUp(options, run, ACCOUNTS, "opencode-accounts");
  const { base } = proof;
  // As if it was downloaded already, which the other part shows.
  const made = yield* openCodeDrive({
    directory: Option.getOrElse(options.drives, () => path.join(proof.temp, "drives")),
    searchPath: (yield* HostProcess.Environment).PATH,
  }).pipe(Effect.provide([FetchHttpClient.layer, NodeCrypto.layer]));
  yield* fs.makeDirectory(drives, { recursive: true });
  yield* fs.copyFile(made, path.join(drives, path.basename(made)));

  gitHub.allowed = true;
  const server = yield* start("opencode-accounts-server.log");
  yield* Console.log("Signing in to two scripted vendors...");
  const threads = yield* Effect.scoped(
    Effect.gen(function* () {
      const project = yield* openProject(server, proof.fixtures.project);
      const user = userOf(project.client);
      yield* user.save(FIRST, openCode());
      yield* user.providerWhen(FIRST, ({ auth }) => auth.status === "unauthenticated");
      yield* user.stays(FIRST);
      yield* user.begin(FIRST, "github-copilot", "DRY0-RUN0");
      yield* user.ended(FIRST);
      const key = yield* user.begin(FIRST, "openrouter-key", "API key");
      yield* user.type(FIRST, key.flowId, `${secrets.key}\r`);
      yield* user.ended(FIRST);
      yield* user.providerWhen(FIRST, ({ models }) => models.length > 100);
      const first = yield* launchVmThread(project, "remember the word marzipan", {
        instanceId: FIRST,
        model: COPILOT_MODEL,
      });
      // Without an account its models are listed again after a sign-out, and never by a start.
      yield* user.save(SECOND, openCode({ freeModels: true }));
      yield* user.providerWhen(SECOND, ({ models }) => models.length > 1);
      yield* project.client["provider.auth.logout"]({ instanceId: SECOND });
      const left = yield* user.providerOf(SECOND);
      const listed = yield* user.providerWhen(SECOND, ({ models }) => models.length > 1);
      return { first: first.threadId, left, listed };
    }),
  );

  yield* Console.log("Starting the server again...");
  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  const again = yield* start("opencode-accounts-again.log");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const project = yield* openProject(again, proof.fixtures.other);
      const { client } = project;
      const user = userOf(client);
      const launch = (text: string, instanceId = FIRST, model = COPILOT_MODEL) =>
        launchVmThread({ ...project }, text, { instanceId, model });
      const kept = yield* user.providerWhen(FIRST, ({ auth }) => auth.status === "authenticated");
      // Looked at all the time, as a login VM that only answers is gone again in seconds.
      const booted = yield* Effect.forEach([FIRST, SECOND], loginRecord).pipe(
        Effect.map((records) => records.filter((record) => record !== undefined)),
        Effect.repeat({
          schedule: Schedule.max([Schedule.spaced("200 millis"), Schedule.during("15 seconds")]),
          until: (records) => records.length > 0,
        }),
      );
      const freeKept = yield* user.providerOf(SECOND);
      // As after an update that brings another version of OpenCode.
      yield* fs.remove(drives, { recursive: true });
      const continued = yield* send(client, threads.first, "again").pipe(
        Effect.map((projection) => projection.runs.at(-1)?.status ?? "no run"),
        Effect.catch((error) => Effect.succeed(String(error.message))),
      );
      yield* push(
        "Another start of the server knows the sign-in and its models without starting a VM, and a turn downloads OpenCode again where it is missing",
        kept?.models.some(({ slug }) => slug === COPILOT_MODEL) === true &&
          booted.length === 0 &&
          continued === "completed" &&
          (yield* fs.readDirectory(drives)).some((name) => name.endsWith(".sqfs")),
        `${kept?.auth.label}, ${kept?.models.length} models, ${booted.length} login VMs; the thread goes on: ${continued}`,
      );
      yield* push(
        "Free models are listed again after a sign-out, and the next start keeps them without a VM",
        (threads.left?.models.length ?? 0) <= 1 &&
          (threads.listed?.models.length ?? 0) > 1 &&
          booted.length === 0 &&
          freeKept?.models.length === threads.listed?.models.length,
        `right after it ${threads.left?.models.length}, then ${threads.listed?.models.length}, after the start ${freeKept?.models.length}; ${booted.length} login VMs`,
      );

      gitHub.token = secrets.second;
      yield* user.save(SECOND, openCode());
      yield* user.providerWhen(SECOND, ({ auth }) => auth.status === "unauthenticated");
      yield* user.stays(SECOND);
      yield* user.begin(SECOND, "github-copilot", "DRY0-RUN0");
      const second = yield* user.ended(SECOND);
      const tokensOf = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
        const { result, requests } = yield* proof.asked(launch("hi", instanceId));
        return {
          result,
          tokens: [...new Set(requests.map(({ authorization }) => authorization))],
        };
      });
      const ofSecond = yield* tokensOf(SECOND);
      const working = yield* Effect.forkScoped(tokensOf(FIRST));
      const login = yield* loginRecord(FIRST).pipe(
        Effect.repeat({ schedule: Schedule.spaced("200 millis"), until: (found) => !!found }),
        Effect.timeout("1 minute"),
      );
      const loginFolder = path.relative(base, login?.directory ?? "none");
      const ofFirst = yield* Fiber.join(working);
      const only = (tokens: ReadonlyArray<string>, secret: string) =>
        tokens.length > 0 && tokens.every((text) => text.includes(secret));
      yield* push(
        "Two OpenCodes have an account each",
        second?.phase === "succeeded" &&
          only(ofSecond.tokens, secrets.second) &&
          only(ofFirst.tokens, secrets.first),
        `${summary(ofSecond.result.projection)}; each asks with its own token: ${only(ofSecond.tokens, secrets.second)}, ${only(ofFirst.tokens, secrets.first)}`,
      );

      const [tokenIn = [], keyIn = []] = yield* filesWith(secrets.first, secrets.key);
      const isLoginDisk = (file: string) => file.startsWith(`${loginFolder}/`);
      yield* push(
        "The token and the key are in the login VM and nowhere else: no log, setting, database or thread's VM",
        tokenIn.length > 0 && keyIn.length > 0 && [...tokenIn, ...keyIn].every(isLoginDisk),
        `token: ${tokenIn.join(", ")}; key: ${keyIn.join(", ")}`,
      );

      yield* Console.log("Signing out while a turn runs...");
      const running = yield* Effect.forkScoped(send(client, threads.first, "SAY: 120"));
      yield* Effect.sleep("6 seconds");
      yield* client["server.logoutAcpRegistry"]({ instanceId: FIRST });
      const stopped = yield* Fiber.join(running);
      const said = yield* user.authWhen(FIRST, ({ message }) => message !== null, "10 seconds");
      const out = yield* user.providerWhen(FIRST, ({ auth }) => auth.status === "unauthenticated");
      const leftOver = (yield* filesWith(secrets.first, secrets.key)).flat();
      const other = yield* tokensOf(SECOND);
      const refusedOut = yield* refusal(launch("hi"));
      yield* push(
        "Signing out ends the running turn and deletes the sign-in, of this OpenCode alone",
        out?.supportsVmIsolation === false &&
          leftOver.length === 0 &&
          stopped.runs.at(-1)?.status === "failed" &&
          (errorsOf(stopped).at(-1)?.includes("was signed out") ?? false) &&
          only(other.tokens, secrets.second) &&
          refusedOut.includes("Sign in to"),
        `the turn: ${stopped.runs.at(-1)?.status} ${errorsOf(stopped).at(-1) ?? ""}; said: ${said?.message}; files with them: ${leftOver.join(", ") || "none"}; the other works: ${other.result.projection.runs.at(-1)?.status}; a new thread: ${refusedOut}`,
      );

      gitHub.token = secrets.again;
      yield* user.stays(FIRST);
      yield* user.begin(FIRST, "github-copilot", "DRY0-RUN0");
      const back = yield* user.ended(FIRST);
      const resumed = yield* proof.asked(send(client, threads.first, "which word?"));
      yield* push(
        "Signed in again, the thread goes on and the model gets what was said before",
        back?.phase === "succeeded" &&
          resumed.result.runs.at(-1)?.status === "completed" &&
          resumed.requests.some(
            ({ authorization, body }) =>
              authorization.includes(secrets.again) && body.includes("marzipan"),
          ),
        `${back?.phase}; ${summary(resumed.result)}`,
      );

      yield* user.save(SECOND, openCode({ freeModels: true }));
      const free = yield* user.providerWhen(
        SECOND,
        ({ models }) => models.some(({ slug }) => FREE_MODELS.test(slug)),
        "2 minutes",
      );
      const freeModel = free?.models.find(({ slug }) => FREE_MODELS.test(slug))?.slug;
      yield* client["server.logoutAcpRegistry"]({ instanceId: SECOND });
      const withoutAccount = yield* user.providerWhen(
        SECOND,
        ({ auth }) => auth.status === "unknown",
      );
      const from = hosts.length;
      const freeTurn = yield* proof.asked(launch("hi", SECOND, freeModel));
      const asked = hosts.slice(from).filter((host) => host.startsWith("opencode.ai"));
      yield* push(
        "Free models work without an account once they are switched on",
        freeModel !== undefined &&
          withoutAccount?.supportsVmIsolation === true &&
          freeTurn.result.projection.runs.at(-1)?.status === "completed" &&
          asked.length > 0 &&
          asked.every((url) => !url.includes("console")),
        `${freeModel}; ${summary(freeTurn.result.projection)}; asked: ${[...new Set(asked)].join(", ")}`,
      );
      yield* user.save(SECOND, openCode());
      const offAgain = yield* user.providerWhen(
        SECOND,
        ({ auth }) => auth.status === "unauthenticated",
      );
      const freeRefused = yield* send(client, freeTurn.result.threadId, "hi").pipe(
        Effect.map(
          (projection) => `${projection.runs.at(-1)?.status}: ${errorsOf(projection).at(-1)}`,
        ),
        Effect.catch((error) => Effect.succeed(`refused: ${String(error.message)}`)),
      );
      yield* push(
        "Switched off, they are gone, for a thread that had one too",
        offAgain?.models.every(({ slug }) => !FREE_MODELS.test(slug)) === true &&
          !freeRefused.startsWith("completed"),
        `${offAgain?.models.map(({ slug }) => slug).join(", ")}; the thread: ${freeRefused}`,
      );

      const cut = yield* Effect.forkScoped(send(client, threads.first, "SAY: 120"));
      yield* Effect.sleep("6 seconds");
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: { operation: "remove", instanceId: FIRST },
      });
      const removedTurn = errorsOf(yield* Fiber.join(cut)).at(-1);
      const removed = (yield* filesWith(secrets.again)).flat();
      yield* user.save(FIRST, openCode());
      const anew = yield* user.providerWhen(
        FIRST,
        ({ auth }) => auth.status === "unauthenticated",
        "10 seconds",
      );
      yield* push(
        "Removing it ends its turn with the reason and deletes the sign-in, and one added again with its name is signed out",
        removed.length === 0 &&
          (removedTurn?.includes("was removed") ?? false) &&
          anew?.auth.status === "unauthenticated",
        `the turn: ${removedTurn}; files with the token: ${removed.join(", ") || "none"}; added again: ${anew?.auth.status}`,
      );

      const below = (yield* descendants(Number(again.child.pid))).map(({ name }) => name);
      const caught = yield* fs.readFileString(trapped).pipe(Effect.orElseSucceed(() => ""));
      yield* push(
        "The host started no OpenCode, nor anything to install or run one",
        caught === "" && !below.some((name) => /opencode/iu.test(name)),
        `started: ${caught.trim() || "none"}; below the server: ${[...new Set(below)].join(", ")}`,
      );
    }),
  );
});
