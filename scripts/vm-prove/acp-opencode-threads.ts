/**
 * The part of `vm:prove:acp` for what threads with the real OpenCode do beside one turn after another:
 * they are stopped, plan, delegate, lose a VM, renew their sign-in and are deleted. The model and the
 * account that it renews are scripted. Each refresh token works once.
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { loginVmId } from "@t3tools/vm-firecracker/runtime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { awaitSettledRun, encodeJson, randomId, type T3Client } from "../vm-prove.ts";
import {
  AT_LOGIN,
  MODEL_HOST,
  type OpenCodeProofOptions,
  order,
  scriptedProvider,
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

const P = "19 OpenCode threads";
const OPENCODE = ProviderInstanceId.make("acp_opencode");
const LOGIN_VM = loginVmId(OPENCODE);
const MODEL = "scripted/plain";
/** Instances that are removed: while the server is off, by a client that leaves, and during work. */
const DIES = ProviderInstanceId.make("acp_dies");
const LEAVES = ProviderInstanceId.make("acp_leaves");
const BUSY = ProviderInstanceId.make("acp_busy");
/** With so much memory a login VM takes two threads. */
const MEMORY_MIB = 1536;
/** With so much all threads of the last checks fit. */
const MORE_MEMORY_MIB = 3072;
const BOOT_ID = "/proc/sys/kernel/random/boot_id";

const DATABASE = `import sqlite3,os,json,time
db = sqlite3.connect(os.path.expanduser("~/.local/share/opencode/opencode.db"))`;
// As the sign-in of an OpenCode account leaves it. Only the first process finds none.
const SIGN_IN = `exec 8> /tmp/vm-prove-sign-in
flock 8
if [ ! -e "$HOME/.vm-prove-signed-in" ]; then
/opt/claude/opencode models --standalone >/dev/null 2>&1 </dev/null
python3 - <<'PYTHON'
${DATABASE}
value = {"type": "oauth", "methodID": "device", "access": "access-0", "refresh": "refresh-0", "expires": 1, "metadata": {"server": "https://${MODEL_HOST}"}}
now = int(time.time() * 1000)
db.execute("insert into credential (id, integration_id, label, value, active, time_created, time_updated) values (?, ?, ?, ?, 1, ?, ?)", ("cred_vmprove", "opencode", "default", json.dumps(value), now, now))
db.commit()
PYTHON
touch "$HOME/.vm-prove-signed-in"
sync
fi
exec 8>&-`;
/** Says whether its login VM's disk has been in use before. */
const REPORT_DISK = `curl -s -d "disk $([ -e "$HOME/.vm-prove-used" ] && echo old || echo new)" https://${MODEL_HOST}/report
touch "$HOME/.vm-prove-used"
sync`;
const LIST_SESSIONS = `python3 - <<'PYTHON'
${DATABASE}
print(json.dumps([list(row) for row in db.execute("select id, directory from session_v2")]))
PYTHON`;

const decodeSettings = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.StructWithRest(
      Schema.Struct({ providerInstances: Schema.Record(Schema.String, Schema.Unknown) }),
      [Schema.Record(Schema.String, Schema.Unknown)],
    ),
  ),
);

const statusOf = (projection: OrchestrationV2ThreadProjection) => projection.runs.at(-1)?.status;
const completed = (projection: OrchestrationV2ThreadProjection) =>
  statusOf(projection) === "completed";
const lastError = (projection: OrchestrationV2ThreadProjection) =>
  errorsOf(projection).at(-1) ?? "no error";
const shell = (command: string) => order([["work_shell", { command }]]);

/** An account whose refresh tokens work once, and whose access tokens are due for renewal at once. */
const makeAccount = () => {
  const renewals: Array<string> = [];
  const refused: Array<string> = [];
  return {
    renewals,
    refused,
    answer: (route: string, body: string) => {
      if (route !== "/auth/device/token") return undefined;
      const used = /refresh-\d+/u.exec(body)?.[0] ?? "none";
      if (used !== `refresh-${renewals.length}`) {
        refused.push(used);
        return { status: 400, body: '{"error":"invalid_grant"}' };
      }
      renewals.push(used);
      const { length } = renewals;
      // It renews what lasts for less than five minutes.
      return {
        body: `{"access_token":"access-${length}","refresh_token":"refresh-${length}","expires_in":301}`,
      };
    },
  };
};

/** Keeps T3 Code's own requests, for titles and branches, waiting while it is told to. */
const makeNames = () => {
  let released: PromiseWithResolvers<void> | undefined;
  let waiting = 0;
  return {
    hold: async (route: string, body: string) => {
      if (released === undefined || !route.endsWith("/chat/completions")) return;
      if (body.includes('"tools":')) return;
      waiting += 1;
      await released.promise;
      waiting -= 1;
    },
    waiting: () => waiting,
    setSlow: (slow: boolean) => {
      released?.resolve();
      released = slow ? Promise.withResolvers<void>() : undefined;
    },
  };
};

export const proveOpenCodeThreads = Effect.fn("vmProve.openCodeThreads")(function* (
  options: OpenCodeProofOptions,
  run: ProofRun,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const account = makeAccount();
  const names = makeNames();
  const env = {
    OPENCODE_CONFIG_CONTENT: yield* encodeJson({
      model: MODEL,
      ...scriptedProvider("vm-prove", { plain: { name: "Plain" } }),
    }),
  };
  const openCode = yield* setUpOpenCode(options, {
    name: "opencode-threads",
    instances: {
      [OPENCODE]: { before: `${SIGN_IN}\n${AT_LOGIN}`, env },
      [DIES]: { before: ":", env },
      [LEAVES]: { before: ":", env },
      [BUSY]: { before: REPORT_DISK, env },
    },
    settings: () => ({
      defaultModelSelection: { instanceId: OPENCODE, model: MODEL },
      vm: { memoryMib: MEMORY_MIB },
    }),
    projectFiles: {},
    other: async (request, body) => {
      await names.hold(request.url ?? "", body);
      return account.answer(request.url ?? "", body);
    },
  });
  const stateDir = path.join(openCode.base, "userdata");
  const settingsFile = path.join(stateDir, "settings.json");
  const folderOf = (instanceId: ProviderInstanceId) =>
    Effect.map(openCode.recordOf(loginVmId(instanceId)), (record) => record?.directory ?? "");
  const waitFor = <E, R>(
    condition: Effect.Effect<boolean, E, R>,
    timeout: "15 seconds" | "1 minute",
  ) =>
    condition.pipe(
      Effect.repeat({ schedule: Schedule.spaced("200 millis"), until: (met) => met }),
      Effect.timeoutOption(timeout),
      Effect.map(Option.getOrElse(() => false)),
    );
  const { atLogin, models, recordOf, start, stopVm } = openCode;
  const push = (name: string, ok: boolean, detail: string) =>
    void run.checks.push(check(P, name, ok, detail));

  const on = (client: T3Client) => {
    const projectionOf = (threadId: ThreadId) =>
      client["orchestration.getThreadProjection"]({ threadId });
    /** Sends `text`, does `meanwhile` a moment later, and waits for the turn's end. */
    const during = Effect.fnUntraced(function* <E, R>(
      threadId: ThreadId,
      text: string,
      meanwhile: Effect.Effect<unknown, E, R>,
    ) {
      const turn = yield* Effect.forkScoped(send(client, threadId, text));
      yield* Effect.sleep("3 seconds");
      yield* meanwhile;
      return yield* Fiber.join(turn);
    }, Effect.scoped);
    const setMode = Effect.fnUntraced(function* (
      threadId: ThreadId,
      interactionMode: "default" | "plan",
    ) {
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make(yield* randomId),
        threadId,
        interactionMode,
      });
    });
    return { projectionOf, during, setMode };
  };
  const toolsOfLast = () => models.seen.at(-1)?.tools ?? [];

  const server = yield* start("opencode-threads-server.log");
  const kept = yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(server, openCode.fixtures.project);
      const { projectionOf, during, setMode } = on(client);
      const launch = (text: string, generateTitle = false, instanceId = OPENCODE) =>
        launchVmThread({ client, projectId }, text, {
          instanceId,
          model: MODEL,
          generateTitle,
        });

      const [first, second] = yield* Effect.all([launch("hi", true), launch("hi")], {
        concurrency: 2,
      });
      run.probing = true;
      const { threadId } = first;
      push(
        "Two threads that renew one sign-in at once both keep it",
        completed(first.projection) &&
          completed(second.projection) &&
          account.renewals.length > 0 &&
          account.refused.length === 0,
        `${account.renewals.length} renewals, ${account.refused.length} refused; ${summary(first.projection)}; ${summary(second.projection)}`,
      );

      const third = yield* launch("hi");
      push(
        "A thread more than its memory has room for is told so, and the others go on",
        /^2 threads are using this provider/u.test(lastError(third.projection)) &&
          completed(yield* send(client, threadId, "hi")) &&
          completed(yield* send(client, second.threadId, "hi")),
        lastError(third.projection),
      );

      const named = yield* projectionOf(threadId).pipe(
        Effect.repeat({
          schedule: Schedule.spaced("500 millis"),
          until: ({ thread }) =>
            thread.title === "Scripted title" &&
            thread.branch?.endsWith("scripted-branch") === true,
        }),
        Effect.timeoutOption("30 seconds"),
        Effect.flatMap(
          Option.match({ onNone: () => projectionOf(threadId), onSome: Effect.succeed }),
        ),
      );
      const ownRequests = models.seen.filter(({ tools }) => tools.length === 0);
      push(
        "OpenCode names the thread and its branch, in a run that has no tools",
        named.thread.title === "Scripted title" &&
          /scripted-branch/u.test(named.thread.branch ?? "") &&
          ownRequests.length >= 2 &&
          !named.turnItems.some(
            (item) => item.type === "system_notice" && item.title === "Branch not renamed",
          ),
        `title ${named.thread.title}, branch ${named.thread.branch}, ${ownRequests.length} requests without tools`,
      );

      const interrupt = Effect.gen(function* () {
        const runId = (yield* projectionOf(threadId)).runs.at(-1)!.id;
        yield* client["orchestration.dispatchCommand"]({
          type: "run.interrupt",
          commandId: CommandId.make(yield* randomId),
          threadId,
          runId,
        });
      });
      const inAnswer = yield* during(threadId, "SAY: 30", interrupt);
      const inShell = yield* during(threadId, shell("sleep 301; touch /tmp/went-on"), interrupt);
      const afterStop = yield* send(client, threadId, shell("pgrep -fx 'sleep 301' || echo none"));
      push(
        "Stop ends an answer and a command, and the thread goes on after it",
        statusOf(inAnswer) === "interrupted" &&
          statusOf(inShell) === "interrupted" &&
          completed(afterStop) &&
          replyOf(afterStop).includes("none"),
        `${statusOf(inAnswer)}, ${statusOf(inShell)}; ${summary(afterStop).slice(-200)}`,
      );

      const openCommands = (projection: OrchestrationV2ThreadProjection) =>
        projection.turnItems.filter(
          ({ type, status }) => type === "command_execution" && status === "running",
        ).length;
      const crashes: Array<readonly [OrchestrationV2ThreadProjection, boolean]> = [];
      for (const program of ["serve", "acp"]) {
        const crash = yield* during(
          threadId,
          shell("sleep 20"),
          atLogin(
            `for pid in $(pgrep -x opencode); do tr '\\0' ' ' < /proc/$pid/cmdline | grep -q ' ${program} ' && kill -9 $pid; done; echo done`,
          ),
        );
        crashes.push([crash, completed(yield* send(client, threadId, "hi"))]);
      }
      push(
        "An OpenCode that crashes ends its turn and its commands with a plain sentence, and the next message works",
        crashes.every(
          ([crash, next]) =>
            next &&
            statusOf(crash) === "failed" &&
            openCommands(crash) === 0 &&
            /ended unexpectedly\. Send the message again\.$/u.test(lastError(crash)),
        ),
        crashes
          .map(
            ([crash, next]) => `${lastError(crash)} ${openCommands(crash)} running, next ${next}`,
          )
          .join("; "),
      );

      yield* setMode(threadId, "plan");
      yield* send(client, threadId, order([["work_write", { path: "planned.txt", content: "x" }]]));
      const planTools = toolsOfLast();

      yield* Effect.all([launch("hi", false, DIES), launch("hi", false, LEAVES)], {
        concurrency: 2,
      });
      const folders = { dies: yield* folderOf(DIES), leaves: yield* folderOf(LEAVES) };
      yield* client["server.updateSettings"]({
        patch: { vm: { memoryMib: MORE_MEMORY_MIB } },
      });
      return { threadId, second: second.threadId, planTools, folders };
    }),
  );

  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  // As a server leaves it that dies after saving one removal, and before saving another.
  const removals = path.join(stateDir, "login-vm-removals");
  yield* fs.makeDirectory(removals, { recursive: true });
  for (const id of [DIES, LEAVES])
    yield* fs.writeFileString(path.join(removals, `${id}.asked`), "");
  const { providerInstances, ...settings } = yield* decodeSettings(
    yield* fs.readFileString(settingsFile),
  );
  const { [DIES]: _removed, ...instances } = providerInstances;
  yield* fs.writeFileString(
    settingsFile,
    yield* encodeJson({ ...settings, providerInstances: instances }),
  );
  yield* Console.log("Starting the server again...");
  const next = yield* start("opencode-threads-server-2.log");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(next, openCode.fixtures.other);
      const { projectionOf, setMode } = on(client);
      const { threadId, planTools, folders } = kept;
      const gone = (folder: string) => Effect.map(fs.exists(folder), (there) => !there);
      const launch = (instanceId: ProviderInstanceId, text: string, generateTitle = false) =>
        launchVmThread({ client, projectId }, text, { instanceId, model: MODEL, generateTitle });

      const diesGone = yield* waitFor(gone(folders.dies), "15 seconds");
      const leavesStays = yield* fs.exists(folders.leaves);
      push(
        "A server that died during a removal deletes the login VM once it runs again, and none whose removal wasn't saved",
        folders.dies !== "" && folders.leaves !== "" && diesGone && leavesStays,
        `saved: gone ${diesGone}; not saved: there ${leavesStays}`,
      );

      yield* setMode(threadId, "default");
      const files = yield* send(
        client,
        threadId,
        order([
          ["work_write", { path: "written.txt", content: "x" }],
          ["work_shell", { command: "ls" }],
        ]),
      );
      push(
        "A plan has no tools that change files, and ends with plan mode, also when the server restarted in between",
        planTools.includes("work_shell") &&
          !planTools.includes("work_write") &&
          !planTools.includes("work_edit") &&
          replyOf(files).includes("written.txt") &&
          !replyOf(files).includes("planned.txt"),
        `plan: ${planTools.filter((tool) => tool.startsWith("work_")).join(", ")}; then ${summary(files).slice(-200)}`,
      );

      const task = {
        title: "child",
        isolation: "vm",
        mode: "async",
        task: shell(`cat ${BOOT_ID}; echo x > child.txt; ls`),
      };
      const ownBoot = replyOf(yield* send(client, threadId, shell(`cat ${BOOT_ID}`)));
      const delegated = yield* send(client, threadId, order([["t3-code_delegate_task", task]]));
      const ordinal = (delegated.runs.at(-1)?.ordinal ?? 0) + 1;
      const woken = yield* awaitSettledRun(client, threadId, ordinal);
      const childId = woken.subagents.findLast(
        ({ origin }) => origin === "app_owned",
      )?.childThreadId;
      const child = childId == null ? undefined : yield* projectionOf(childId);
      const childSaid = child === undefined ? "no child" : replyOf(child);
      const parentFiles = replyOf(yield* send(client, threadId, shell(`cat ${BOOT_ID}; ls`)));
      const bootOf = (said: string) => /[\da-f]{8}-[\da-f-]{27}/u.exec(said)?.[0];
      push(
        "A task in a VM of its own works there, its parent in the same login VM stays in its own, and is told of the end",
        completed(woken) &&
          childSaid.includes("child.txt") &&
          !parentFiles.includes("child.txt") &&
          bootOf(childSaid) !== undefined &&
          bootOf(childSaid) !== bootOf(parentFiles) &&
          bootOf(ownBoot) === bootOf(parentFiles),
        `child: ${childSaid}; parent: ${parentFiles}; ${summary(woken).slice(0, 200)}`,
      );

      yield* stopVm(LOGIN_VM);
      const { length: before } = account.renewals;
      const cut = yield* Effect.forkScoped(send(client, threadId, "SAY: 30"));
      yield* Effect.sync(() => account.renewals.length).pipe(
        Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (now) => now > before }),
        Effect.timeout("30 seconds"),
      );
      yield* Effect.sleep("2 seconds");
      yield* stopVm(LOGIN_VM);
      const cutTurn = yield* Fiber.join(cut);
      const afterCut = yield* send(client, threadId, "hi");
      push(
        "A login VM that is cut off two seconds after a renewal still has the sign-in, and the thread goes on",
        statusOf(cutTurn) === "failed" &&
          completed(afterCut) &&
          account.renewals.length > before + 1 &&
          account.refused.length === 0,
        `${lastError(cutTurn)}; then ${summary(afterCut).slice(-100)}; refused: ${account.refused.join(", ") || "none"}`,
      );

      const sessionOf = (projection: OrchestrationV2ThreadProjection) =>
        projection.providerThreads.at(-1)?.nativeThreadRef?.nativeId?.split("/").at(-1) ?? "none";
      const deleted = sessionOf(yield* projectionOf(kept.second));
      const stays = sessionOf(yield* projectionOf(threadId));
      const sessions = atLogin(LIST_SESSIONS);
      const all = yield* sessions;
      yield* client["orchestration.dispatchCommand"]({
        type: "thread.delete",
        commandId: CommandId.make(yield* randomId),
        threadId: kept.second,
      });
      const left = yield* sessions.pipe(
        Effect.repeat({
          schedule: Schedule.spaced("1 second"),
          until: (said) => !said.includes(deleted),
          times: 5,
        }),
      );
      push(
        "Deleting a thread deletes its session in the login VM and no other, and a run for a name leaves none",
        all.includes(deleted) &&
          all.includes(stays) &&
          !left.includes(deleted) &&
          left.includes(stays) &&
          !left.includes("/tmp/t3"),
        `before: ${all.trim()}; after: ${left.trim()}`,
      );

      const more = yield* Effect.forEach([1, 2, 3, 4], () => launch(OPENCODE, "hi"), {
        concurrency: 2,
      });
      names.setSlow(true);
      yield* Effect.forkScoped(launch(OPENCODE, "hi", true));
      const naming = yield* waitFor(
        Effect.sync(() => names.waiting() > 0),
        "1 minute",
      );
      for (const thread of more) {
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.delete",
          commandId: CommandId.make(yield* randomId),
          threadId: thread.threadId,
        });
      }
      yield* Effect.sleep("1 second");
      const during = yield* send(
        client,
        threadId,
        order([["work_write", { path: "during.txt", content: "x" }]]),
      );
      const runId = during.runs.at(-1)?.id;
      const captured = yield* waitFor(
        Effect.map(projectionOf(threadId), ({ checkpoints }) =>
          checkpoints.some((checkpoint) => checkpoint.runId === runId),
        ),
        "15 seconds",
      );
      const stillNaming = names.waiting() > 0;
      names.setSlow(false);
      const theirs = more.map(({ projection }) => sessionOf(projection));
      const forgotten = yield* waitFor(
        Effect.map(sessions, (said) => !theirs.some((id) => said.includes(id))),
        "1 minute",
      );
      push(
        "Deleting threads while a name takes long holds up no other thread's checkpoint, and their sessions go after it",
        naming &&
          completed(during) &&
          captured &&
          stillNaming &&
          forgotten &&
          !theirs.includes("none"),
        `a name was being made: ${naming}, ${stillNaming}; checkpoint: ${captured}; sessions gone: ${forgotten}`,
      );

      const busy = yield* launch(BUSY, "hi");
      const inVain = yield* Effect.forkScoped(send(client, busy.threadId, "SAY: 30"));
      names.setSlow(true);
      // The branch of the second waits for the first's. Both threads start once they have one.
      for (let thread = 0; thread < 2; thread += 1) {
        yield* Effect.forkScoped(launch(BUSY, "hi", true));
      }
      const busyNaming = yield* waitFor(
        Effect.sync(() => names.waiting() > 0),
        "1 minute",
      );
      yield* Effect.sleep("3 seconds");
      const busyFolder = yield* folderOf(BUSY);
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: { operation: "remove", instanceId: BUSY },
      });
      const { length: reportsBefore } = models.reports;
      const busyGone = yield* gone(busyFolder);
      names.setSlow(false);
      const cameBack = yield* waitFor(
        Effect.map(openCode.recordOf(loginVmId(BUSY)), (record) => record !== undefined),
        "15 seconds",
      );
      const ended = yield* Fiber.join(inVain);
      push(
        "A provider that is removed while a thread works and others get their names gets no new login VM",
        busyNaming && busyFolder !== "" && busyGone && !cameBack && statusOf(ended) === "failed",
        `folder gone: ${busyGone}, VM came back: ${cameBack}; ${lastError(ended)}`,
      );

      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: {
          operation: "upsert",
          instanceId: BUSY,
          instance: {
            driver: ProviderDriverKind.make("acpRegistry"),
            enabled: true,
            config: { source: "local", commandPath: "opencode", commandArgs: ["acp"] },
          },
        },
      });
      const again = yield* launch(BUSY, "hi");
      push(
        "A provider that is added with the id of a removed one starts with a new disk",
        completed(again.projection) && models.reports[reportsBefore] === "disk new",
        `${summary(again.projection)}; ${models.reports.join(", ")}`,
      );

      const leaving = yield* launch(LEAVES, "hi");
      const leavesFolder = yield* folderOf(LEAVES);
      yield* Effect.forkScoped(send(client, leaving.threadId, "SAY: 30"));
      yield* Effect.scoped(
        Effect.gen(function* () {
          const other = yield* openClient(next);
          yield* Effect.forkScoped(
            other["server.updateSettings"]({
              patch: {},
              providerInstanceMutation: { operation: "remove", instanceId: LEAVES },
            }),
          );
          yield* Effect.sleep("60 millis");
        }),
      );
      const leftGone = yield* waitFor(gone(leavesFolder), "15 seconds");
      const leftInstances = (yield* client["server.getSettings"]({})).providerInstances;
      push(
        "A provider's removal goes on to its end when the client leaves",
        leavesFolder !== "" && leftGone && !Object.hasOwn(leftInstances, LEAVES),
        `folder gone: ${leftGone}, in the settings: ${Object.hasOwn(leftInstances, LEAVES)}`,
      );

      // A login VM that nobody uses shuts down.
      yield* send(client, threadId, "hi");
      const directory = yield* folderOf(OPENCODE);
      const had = yield* fs.exists(directory);
      yield* client["server.updateSettings"]({
        patch: {},
        providerInstanceMutation: { operation: "remove", instanceId: OPENCODE },
      });
      const has = yield* fs.exists(directory);
      push(
        "Removing the provider deletes its login VM, with the sign-in",
        directory !== "" && had && !has && (yield* recordOf(LOGIN_VM)) === undefined,
        `its folder before: ${had}, after: ${has}`,
      );
    }),
  );
});
