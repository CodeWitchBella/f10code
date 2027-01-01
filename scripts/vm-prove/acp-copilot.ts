#!/usr/bin/env node
/**
 * OpenCode in a login VM with a real Copilot account, on its cheapest model: does it work with T3
 * Code's tools alone? The user signs in with the code that OpenCode shows. `--dry-run` asks a
 * made-up GitHub instead. `vp run vm:try:copilot --tasks <folder>`
 */
import * as NodeTls from "node:tls";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { generateLeafKey, issueLeaf, loadOrCreateCa } from "@t3tools/vm-firecracker/proxy";
import { VM_GUEST_WORKSPACE } from "@t3tools/vm-firecracker/runtime";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { endWithParents } from "../../apps/server/scripts/vm-acp/endWithParents.ts";
import { openCodeDrive } from "../../apps/server/src/orchestration-v2/Adapters/AcpVmOpenCode.ts";
import {
  checkHost,
  encodeJson,
  exec,
  findImage,
  makeFixtures,
  openTerminal,
  reapVms,
  startServer,
} from "../vm-prove.ts";
import { startScriptedChat } from "./scripted-chat.ts";
import {
  check,
  launchVmThread,
  openProject,
  type ProofRun,
  reportProof,
  summary,
} from "./turns.ts";

const OPENCODE = ProviderInstanceId.make("acp_opencode");
/** A name that resolves; its connections come to this script. */
const REPORT_HOST = "example.net";
const P = "19 Copilot";
const WAITING = "scripted/waiting";
const COPILOT_HOSTS = ["github.com", "api.github.com", "api.githubcopilot.com"];
/** By OpenCode 2.7.0's prices, the cheapest first. */
const CHEAPEST = ["mai-code-2-flash", "gpt-6-luna", "claude-haiku-5.5"].map(
  (model) => `github-copilot/${model}`,
);
const TASKS = [
  [
    "fix",
    "The tests in this project fail. Fix the code, not the tests, and run them to make sure they pass.",
  ],
  [
    "rename",
    "Rename get_usr to find_user everywhere, also in the README. Then give app/cli.py an optional --upper flag, before the command, that prints the result in capitals. Try it.",
  ],
  ["long", "In rates.py, change the limit in rate_431 to 5000. Change nothing else."],
] as const;

/** What is printed of an item when a task or a tool fails. */
const SHOWN = new Set(
  "type status title text message toolName input output exitCode pattern results fileName oldStr newStr".split(
    " ",
  ),
);

/**
 * Runs in the login VM beside its first agent. Only what the pattern lets through leaves the VM: the
 * code, its address and how the sign-in ended.
 */
const SIGN_IN = `oc=/opt/claude/opencode
post() { curl -s --data-binary @- "https://${REPORT_HOST}/$1"; }
until curl -sf "https://${REPORT_HOST}/started" >/dev/null; do sleep 1; done
$oc auth login github-copilot --standalone --method device --answer deploymentType=github.com 2>&1 |
  grep --line-buffered -oE 'Enter code: [A-Z0-9-]+|https://github\\.com/login/[a-z/]+|Connected to GitHub Copilot|Authorization expired|Device authorization failed[a-z_: ]*|This GitHub account (is not|does not)[A-Za-z ,.]*' |
  while read -r line; do printf %s "$line" | post said; done
$oc models --standalone 2>/dev/null | grep '^github-copilot/' | post offered > ~/.vm-prove-config
sync
echo | post ready
until curl -sf "https://${REPORT_HOST}/finished" >/dev/null; do sleep 3; done
$oc stats --standalone --all --models --cost --tools --limit 20 2>/dev/null | sed -E 's/gh[a-z]_[A-Za-z0-9_]+/(token)/g' | post stats
`;
// Not beside T3 Code's own run for a name, which ends at once and takes this with it.
const BEFORE = `if [ "$PWD" != /tmp/t3 ] && mkdir ~/.vm-prove-sign-in 2>/dev/null; then
  setsid sh -c '${SIGN_IN.replaceAll("'", `'\\''`)}' >/dev/null 2>&1 </dev/null &
fi
[ ! -s ~/.vm-prove-config ] || export OPENCODE_CONFIG_CONTENT="$(cat ~/.vm-prove-config)"
`;

/** What GitHub answers a sign-in and Copilot an account. The sign-in waits until `isAllowed`. */
export const makeScriptedGitHub = (
  token: () => string,
  isAllowed: (asked: number) => boolean = (asked) => asked > 1,
) => {
  let asked = 0;
  const model = (id: string) => ({
    model_picker_enabled: true,
    id,
    name: id,
    version: "1",
    supported_endpoints: ["/chat/completions"],
    capabilities: {
      type: "chat",
      family: id,
      limits: {
        max_context_window_tokens: 128_000,
        max_output_tokens: 16_000,
        max_prompt_tokens: 100_000,
      },
      supports: { streaming: true, tool_calls: true },
    },
  });
  return (route: string) => {
    switch (route) {
      case "/login/device/code":
        return JSON.stringify({
          verification_uri: "https://github.com/login/device",
          user_code: "DRY0-RUN0",
          device_code: "dry",
          interval: 1,
        });
      case "/login/oauth/access_token":
        asked += 1;
        return JSON.stringify(
          isAllowed(asked) ? { access_token: token() } : { error: "authorization_pending" },
        );
      case "/copilot_internal/user":
        return JSON.stringify({
          chat_enabled: true,
          endpoints: { api: "https://api.githubcopilot.com" },
        });
      case "/models":
        return JSON.stringify({ data: [model("gpt-6-luna"), model("claude-opus-5")] });
      default:
        return undefined;
    }
  };
};
const dryAnswer = makeScriptedGitHub(() => "gho_dryRun");

const tryOut = Effect.fn("vmProve.copilot")(function* (
  options: {
    readonly temp: string;
    readonly images: Option.Option<string>;
    readonly drives: Option.Option<string>;
    readonly tasks: string;
    readonly model: Option.Option<string>;
    readonly times: number;
    readonly dryRun: boolean;
  },
  run: ProofRun,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const { temp } = options;
  const image = yield* findImage({
    images: options.images,
    home: yield* HostProcess.HomeDirectory,
    temp,
  });
  const base = path.join(temp, "base");
  const home = path.join(temp, "home");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(path.join(base, "userdata"), { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", path.basename(image)));
  yield* Console.log("Making OpenCode's drive, which downloads it the first time...");
  const drive = path.join(base, "vm", "opencode.squashfs");
  yield* fs.copyFile(
    yield* openCodeDrive({
      directory: Option.getOrElse(options.drives, () => path.join(temp, "drives")),
      searchPath: env.PATH,
    }).pipe(Effect.provide([FetchHttpClient.layer, NodeCrypto.layer])),
    drive,
  );

  const now = yield* Clock.currentTimeMillis;
  const ca = yield* loadOrCreateCa(path.join(base, "vm", "proxy-ca.pem"));
  const leafKey = generateLeafKey();
  const key = leafKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const certFor = (host: string) => issueLeaf(ca, host, leafKey.publicKey, now).certificate;
  const signedIn = yield* Deferred.make<string | undefined>();
  const stats = yield* Deferred.make<string>();
  let model: string | undefined;
  let started = false;
  let finished = false;
  const answer = Effect.fnUntraced(function* (route: string, body: string) {
    switch (route) {
      // The model of the first thread, whose turn keeps the VM up until the sign-in is done.
      case "/v1/chat/completions":
        started = true;
        yield* Deferred.await(signedIn);
        return undefined;
      case "/said":
        yield* Console.log(`  OpenCode: ${body}`);
        return "";
      case "/offered": {
        const offered = body.trim().split("\n");
        const wanted = Option.match(options.model, {
          onNone: () => CHEAPEST,
          onSome: (name) => [`github-copilot/${name}`],
        });
        model = wanted.find((name) => offered.includes(name));
        const agents = ["compaction", "general", "explore", "summary"].map((name) => [
          name,
          { model },
        ]);
        return yield* encodeJson({ model, agents: Object.fromEntries(agents) });
      }
      case "/ready":
        yield* Deferred.succeed(signedIn, model);
        return "";
      // OpenCode has made its database, which a second one can't do at the same time.
      case "/started":
        return started ? "" : undefined;
      case "/finished":
        return finished ? "" : undefined;
      case "/stats":
        yield* Deferred.succeed(stats, body);
        return "";
      default:
        return options.dryRun ? dryAnswer(route) : undefined;
    }
  });
  const runAnswer = Effect.runPromiseWith(yield* Effect.context());
  const chat = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startScriptedChat(
        {
          key,
          cert: certFor(REPORT_HOST),
          SNICallback: (host, done) =>
            done(null, NodeTls.createSecureContext({ key, cert: certFor(host) })),
        },
        async (request, body) => {
          const own = await runAnswer(answer(request.url ?? "", body));
          return own === undefined ? undefined : { body: own };
        },
      ),
    ),
    (server) => Effect.sync(() => server.close()),
  );

  const waiting = yield* encodeJson({
    model: WAITING,
    providers: {
      scripted: {
        name: "Scripted",
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `https://${REPORT_HOST}/v1`, apiKey: "none" },
        models: { waiting: { name: "Waiting" } },
      },
    },
  });
  yield* fs.writeFileString(
    path.join(base, "userdata", "settings.json"),
    yield* encodeJson({
      providerInstances: {
        [OPENCODE]: {
          driver: "acpRegistry",
          enabled: true,
          config: { source: "local", commandPath: "opencode", commandArgs: ["acp"] },
        },
        claudeAgent: { driver: "claudeAgent", enabled: false },
        codex: { driver: "codex", enabled: false },
      },
      defaultModelSelection: { instanceId: OPENCODE, model: WAITING },
    }),
  );

  const { project } = yield* makeFixtures(path.join(temp, "w"));
  const python = { env: { PATH: env.PATH } };
  for (const [task] of TASKS) {
    yield* exec("python3", ["-I", path.join(options.tasks, "mk.py"), task, project], python);
  }
  const checker = yield* fs.readFileString(path.join(options.tasks, "check.py"));
  const git = (...args: ReadonlyArray<string>) =>
    exec("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: project,
      env: { PATH: env.PATH, HOME: home },
    });
  yield* git("add", "--all");
  yield* git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "Tasks");
  yield* git("push", "-q", "origin", "main");

  const server = yield* startServer({
    base,
    packaged: undefined,
    scripted: undefined,
    logFile: path.join(temp, "server.log"),
    source: {
      entry: yield* path.fromFileUrl(
        new URL("../../apps/server/scripts/vm-acp/server.ts", import.meta.url),
      ),
      env: {
        HOME: home,
        PATH: env.PATH ?? "",
        VM_PROVE_LOGINS: yield* encodeJson({
          [OPENCODE]: {
            drive,
            // Copilot can name another of its hosts for an account.
            hosts: [REPORT_HOST, ...COPILOT_HOSTS, "*.githubcopilot.com"],
            openCode: { before: BEFORE, env: { OPENCODE_CONFIG_CONTENT: waiting } },
          },
        }),
        VM_PROVE_MODELS: yield* encodeJson({
          hosts: options.dryRun ? [REPORT_HOST, ...COPILOT_HOSTS] : [REPORT_HOST],
          port: chat.port,
        }),
      },
    },
  });
  const { client, projectId } = yield* openProject(server, project);
  run.probing = true;
  yield* Console.log(
    "Starting OpenCode's VM. Its sign-in shows an address and a code in a minute:",
  );
  yield* launchVmThread({ client, projectId }, "Wait.", {
    instanceId: OPENCODE,
    model: WAITING,
  }).pipe(Effect.ignore, Effect.forkScoped);
  const cheapest = yield* Deferred.await(signedIn).pipe(
    Effect.timeoutOrElse({ duration: "16 minutes", orElse: () => Effect.undefined }),
  );
  if (cheapest === undefined) {
    run.checks.push(check(P, "Signs in, and Copilot offers a cheap model", false, "see above"));
    return;
  }

  const rounds = Array.from({ length: options.times }, () => TASKS).flat();
  for (const [task, prompt] of rounds) {
    yield* Console.log(`${task}, on ${cheapest}...`);
    const text = options.dryRun ? `CALL: work_shell {"command":"echo ran; ls"}` : prompt;
    const [took, { threadId, projection }] = yield* Effect.timed(
      launchVmThread({ client, projectId }, text, { instanceId: OPENCODE, model: cheapest }),
    );
    // It runs what the model wrote, so only in that thread's VM.
    const verdict = yield* Effect.scoped(
      Effect.gen(function* () {
        const terminal = yield* openTerminal(client, threadId, project);
        yield* terminal.upload("/tmp/check.py", checker);
        return yield* terminal.shell(
          `python3 /tmp/check.py ${task} ${VM_GUEST_WORKSPACE} 2>&1 | tail -n1; git status --short | tr '\\n' ' '`,
          "the check of a task",
        );
      }),
    );
    // The project is made up, so what was done with it can be shown.
    const passed = verdict.trim().startsWith("PASS");
    for (const item of projection.turnItems) {
      if (passed && item.status !== "failed") continue;
      const whole = yield* client["orchestration.getTurnItem"]({ threadId, itemId: item.id });
      const fields = Object.entries(whole.item ?? item).filter(([name]) => SHOWN.has(name));
      yield* Console.log(`  ${(yield* encodeJson(Object.fromEntries(fields))).slice(0, 1_500)}`);
    }
    const kinds = projection.turnItems.map(({ type }) => type);
    const steps = [...new Set(kinds)].map(
      (kind) => `${kinds.filter((other) => other === kind).length} ${kind}`,
    );
    run.checks.push(
      check(
        P,
        `Does the task "${task}"`,
        passed,
        `${verdict.trim().replaceAll("\n", "; ")}; ${Math.round(Duration.toSeconds(took))} s; ${steps.join(", ")}; ${summary(projection)}`,
      ),
    );
  }
  finished = true;
  const used = yield* Deferred.await(stats).pipe(
    Effect.timeoutOrElse({ duration: "1 minute", orElse: () => Effect.succeed("(no answer)") }),
  );
  yield* Console.log(`\nWhat OpenCode says it used:\n${used}`);
}, Effect.scoped);

const command = Command.make(
  "vm-prove-copilot",
  {
    images: Flag.String("images").pipe(
      Flag.withDescription("Images folder holding the checkout's image, as for vm:prove."),
      Flag.optional,
    ),
    drives: Flag.String("drives").pipe(
      Flag.withDescription("Folder that keeps OpenCode's drive for the next run."),
      Flag.optional,
    ),
    tasks: Flag.String("tasks").pipe(
      Flag.withDescription("Folder with mk.py and check.py, which make and check the tasks."),
    ),
    model: Flag.String("model").pipe(
      Flag.withDescription("A model of Copilot's, instead of the cheapest that it offers."),
      Flag.optional,
    ),
    times: Flag.Int("times").pipe(
      Flag.withDescription("How often to do each task."),
      Flag.withDefault(1),
    ),
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Asks a made-up GitHub and a scripted model. The tasks then fail."),
      Flag.withDefault(false),
    ),
  },
  Effect.fn("vmProve.copilotCommand")(function* (options) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* checkHost();
    const temp = yield* fs.makeTempDirectory({ prefix: "t3-vm-prove-copilot-" });
    yield* Console.log(`Everything is in ${temp}, the sign-in included, until this ends.`);
    yield* reportProof("OpenCode with Copilot", (run) => tryOut({ ...options, temp }, run)).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const reaped = yield* Effect.exit(reapVms(path.join(temp, "base")));
          yield* fs.remove(temp, { recursive: true, force: true });
          yield* Console.log(
            Exit.isSuccess(reaped)
              ? "The VMs are stopped and that folder is deleted. To end a sign-in at GitHub too: Settings, Applications, Authorized OAuth Apps, OpenCode."
              : "The folder is deleted, but a VM may still run: look at `systemctl --user list-units`.",
          );
        }).pipe(Effect.orDie),
      ),
    );
  }),
).pipe(
  Command.withDescription(
    "Tries OpenCode in a VM of its own with your Copilot account, and deletes the VMs and the sign-in at the end, also after Ctrl-C or a closed terminal. If it is killed (SIGKILL, out of memory), its VMs stop by themselves within a minute, but the folder that it names at the start stays: delete that folder, since the sign-in is in it.",
  ),
);

if (import.meta.main) {
  endWithParents();
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide([NodeServices.layer, NetService.layer, SystemdUnits.layer]),
    NodeRuntime.runMain,
  );
}
