/**
 * The part of `vm:prove:acp` for what a thread with the real OpenCode waits for: its user's answer to a
 * question, and commands that go on after its turn, whose end wakes it. The model is scripted.
 */
import { CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import { loginVmId } from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";

import { openCodeRecipe } from "../../apps/server/src/orchestration-v2/Adapters/AcpVmOpenCode.ts";
import { VM_COMMANDS_ENDED } from "../../apps/server/src/vm/VmBackgroundCommands.ts";
import { awaitSettledRun, encodeJson, randomId, type T3Client } from "../vm-prove.ts";
import {
  makeAccount,
  MODEL_HOST,
  type OpenCodeProofOptions,
  order,
  scriptedProvider,
  setUpOpenCode,
  SIGN_IN,
} from "./opencode-server.ts";
import {
  awaitHibernated,
  check,
  launchVmThread,
  openClient,
  openProject,
  type ProofRun,
  replyOf,
  send,
  summary,
} from "./turns.ts";

const P = "20 OpenCode waits";
const OPENCODE = ProviderInstanceId.make("acp_opencode");
/** For a thread that is alone in its login VM. */
const ALONE = ProviderInstanceId.make("acp_opencode_alone");
/** Takes its time to end, and says when it begins to. */
const LINGERS = ProviderInstanceId.make("acp_opencode_lingers");
/** Has a sign-in, which it renews each time. */
const RENEWS = ProviderInstanceId.make("acp_opencode_renews");
const MODEL = "scripted/plain";
const ENDING = "the agent is ending";
const LINGER = `trap 'curl -s -d "${ENDING}" https://${MODEL_HOST}/report; sleep 3; exit 0' TERM
"$@" <&0 &
wait`;
/** How long the second server holds a VM for a command. */
const SHORT_HOLD_SECONDS = 5;

type Projection = OrchestrationV2ThreadProjection;
type Question = Extract<
  Projection["turnItems"][number],
  { readonly type: "user_input_request" }
>["questions"][number];

const ask = (question: string, more: object = {}) =>
  [
    "question",
    {
      questions: [
        {
          question,
          header: "Colour",
          options: ["Red", "Blue"].map((label) => ({ label, description: `It is ${label}` })),
          ...more,
        },
      ],
    },
  ] as const;
const background = (command: string) => ["work_shell", { command, background: true }] as const;
const lastRun = ({ runs }: Projection) => runs.at(-1);
const listed = ({ providerThreads }: Projection) =>
  providerThreads.flatMap(({ pendingBackgroundTasks }) => pendingBackgroundTasks ?? []);
const RESTARTED = "the T3 server restarted, and this background work was cancelled";
const idsIn = (text: string) => [...text.matchAll(/with id ([0-9a-f]{8})/gu)].map(([, id]) => id);

export const proveOpenCodeWaits = Effect.fn("vmProve.openCodeWaits")(function* (
  options: OpenCodeProofOptions,
  run: ProofRun,
) {
  const env = {
    OPENCODE_CONFIG_CONTENT: yield* encodeJson({
      model: MODEL,
      ...scriptedProvider("vm-prove", { plain: { name: "Plain" } }),
    }),
  };
  const account = makeAccount();
  const openCode = yield* setUpOpenCode(options, {
    name: "opencode-waits",
    instances: {
      [OPENCODE]: { before: ":", env },
      [ALONE]: { before: ":", env },
      [LINGERS]: {
        before: ":",
        env,
        command: ["/bin/bash", "-c", LINGER, "bash", ...openCodeRecipe.command],
      },
      [RENEWS]: { before: SIGN_IN, env },
    },
    other: (request, body) => account.answer(request.url ?? "", body),
    settings: () => ({ defaultModelSelection: { instanceId: OPENCODE, model: MODEL } }),
    projectFiles: {},
  });
  const { models, recordOf, start, stopVm } = openCode;
  /** What the model was told of the thread's commands at the start of a turn, and the thread shows of it. */
  const wakesOf = ({ turnItems }: Projection) => {
    const ids = turnItems.flatMap((item) =>
      item.type === "assistant_message" ? idsIn(item.text) : [],
    );
    const prompts = new Set(models.seen.map(({ prompt }) => prompt));
    const texts = [...prompts].filter(
      (prompt) =>
        prompt.includes(VM_COMMANDS_ENDED) && ids.some((id) => prompt.includes(`- ${id} `)),
    );
    const shown = turnItems.flatMap((item) => (item.type === "notification" ? [item.summary] : []));
    return Array.from({ length: Math.max(texts.length, shown.length) }, (_, index) => ({
      text: texts[index] ?? "(not told)",
      summary: shown[index] ?? "(not shown)",
    }));
  };
  const push = (name: string, ok: boolean, detail: string) =>
    Effect.andThen(
      Effect.sync(() => run.checks.push(check(P, name, ok, detail))),
      Console.log(ok ? `pass: ${name}` : `FAIL: ${name}\n  ${detail}`),
    );

  /** So that what stops one of them stops none of the others. */
  const checked = <A, E, R>(what: string, prove: Effect.Effect<A, E, R>) =>
    prove.pipe(
      Effect.asVoid,
      Effect.catchCauseIf(
        (cause) => !Cause.hasInterrupts(cause),
        (cause) => push(`The proof of ${what} goes to its end`, false, Cause.pretty(cause)),
      ),
    );

  type ProjectId = Parameters<typeof launchVmThread>[0]["projectId"];
  const on = (client: T3Client) => {
    const read = (threadId: ThreadId) => client["orchestration.getThreadProjection"]({ threadId });
    const until = (
      threadId: ThreadId,
      met: (projection: Projection) => boolean,
      timeout: "20 seconds" | "1 minute" = "1 minute",
    ) =>
      read(threadId).pipe(
        Effect.repeat({ schedule: Schedule.spaced("200 millis"), until: met }),
        Effect.timeoutOption(timeout),
        Effect.flatMap(Option.match({ onNone: () => read(threadId), onSome: Effect.succeed })),
      );
    const launchIn =
      (projectId: ProjectId) =>
      (text: string, instanceId = OPENCODE) =>
        Effect.map(
          launchVmThread({ client, projectId }, text, { instanceId, model: MODEL }),
          ({ threadId }) => threadId,
        );
    const command = Effect.fnUntraced(function* (threadId: ThreadId) {
      return { commandId: CommandId.make(yield* randomId), threadId };
    });
    const stop = Effect.fnUntraced(function* (threadId: ThreadId) {
      const runId = lastRun(yield* read(threadId))!.id;
      yield* client["orchestration.dispatchCommand"]({
        type: "run.interrupt",
        ...(yield* command(threadId)),
        runId,
        holdQueue: true,
      });
    });
    const settled = (threadId: ThreadId, before: Projection) =>
      awaitSettledRun(client, threadId, lastRun(before)!.ordinal + 1).pipe(
        Effect.timeoutOption("90 seconds"),
        Effect.flatMap(Option.match({ onNone: () => read(threadId), onSome: Effect.succeed })),
      );
    /** Sends `text` and gives the question that its turn then waits with. */
    const openQuestion = Effect.fnUntraced(function* (threadId: ThreadId, text: string) {
      const before = yield* read(threadId);
      yield* Effect.forkScoped(send(client, threadId, text).pipe(Effect.ignore));
      const itemsOf = ({ turnItems }: Projection) =>
        turnItems.flatMap((item) => (item.type === "user_input_request" ? [item] : []));
      const isOpen = ({ runtimeRequests }: Projection) =>
        runtimeRequests.some(({ kind, status }) => kind === "user_input" && status === "pending");
      const asking = yield* until(
        threadId,
        (now) => isOpen(now) && itemsOf(now).length > itemsOf(before).length,
      );
      const requestId = asking.runtimeRequests.find(({ status }) => status === "pending")?.id;
      return { before, requestId, questions: [...(itemsOf(asking).at(-1)?.questions ?? [])] };
    });
    /** Asks, answers and waits for the turn's end. */
    const answered = Effect.fnUntraced(function* (
      threadId: ThreadId,
      text: string,
      answersOf: (questions: ReadonlyArray<Question>) => Record<string, unknown>,
      first: Effect.Effect<unknown> = Effect.void,
    ) {
      const { before, requestId, questions } = yield* openQuestion(threadId, text);
      if (requestId === undefined) return { questions, after: yield* read(threadId) };
      yield* first;
      yield* client["orchestration.dispatchCommand"]({
        type: "runtime-request.respond",
        ...(yield* command(threadId)),
        requestId,
        answers: answersOf(questions),
      });
      return { questions, after: yield* settled(threadId, before) };
    }, Effect.scoped);
    const look = order([["work_shell", { command: "pgrep -fx 'sleep 4321' || echo none" }]]);
    /** Whether a command that a restart ended is off the list, and told with the next message and not before. */
    const endedByRestart = Effect.fnUntraced(function* (
      threadId: ThreadId,
      before: Projection,
      patience = 1,
    ) {
      const [id = "none"] = listed(before).map(({ taskId }) => taskId);
      yield* until(threadId, (now) => listed(now).length === 0);
      yield* Effect.sleep("5 seconds");
      const now = yield* read(threadId);
      const from = models.seen.length;
      const after = yield* send(
        client,
        threadId,
        order([
          [
            "work_shell",
            {
              command: `for i in $(seq ${patience}); do pgrep -fx 'sleep 4321' || { echo none after $i; exit; }; sleep 1; done`,
            },
          ],
        ]),
      );
      const told = models.seen
        .slice(from)
        .some(({ prompt }) => prompt.includes(RESTARTED) && prompt.includes(id));
      return {
        ok:
          listed(before).length === 1 &&
          listed(now).length === 0 &&
          now.runs.length === before.runs.length &&
          told &&
          good(after) &&
          replyOf(after).includes("none"),
        detail: `listed ${listed(before).length}, then ${listed(now).length}; ${now.runs.length - before.runs.length} turns more; told: ${told}; ${summary(after).slice(-150)}`,
      };
    });
    return {
      read,
      until,
      launchIn,
      command,
      stop,
      settled,
      openQuestion,
      answered,
      look,
      endedByRestart,
    };
  };
  const valueOf = (question: Question | undefined, label: string) =>
    question?.options.find((option) => option.label === label)?.value ?? label;
  const good = (projection: Projection) => lastRun(projection)?.status === "completed";

  const server = yield* start("opencode-waits-server.log");
  const kept = yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(server, openCode.fixtures.project);
      const t = on(client);
      const { read, until, command, stop, settled, openQuestion, answered, look } = t;
      const launch = t.launchIn(projectId);

      const questions = Effect.gen(function* () {
        const a = yield* launch("hi");
        run.probing = true;
        const single = yield* answered(a, order([ask("Which one?")]), ([question]) => ({
          [question!.id]: valueOf(question, "Blue"),
        }));
        yield* push(
          "A question shows as T3's own, and the chosen answer reaches the model",
          single.questions.length === 1 &&
            single.questions[0]!.question === "Which one?" &&
            single.questions[0]!.options.map(({ label }) => label).join() === "Red,Blue" &&
            good(single.after) &&
            replyOf(single.after).includes('"Which one?\\"=\\"Blue'),
          summary(single.after).slice(-300),
        );
        const own = yield* answered(a, order([ask("Own words?")]), ([question]) => ({
          [question!.id]: "a very dark green",
        }));
        yield* push(
          "An answer in the user's own words reaches the model",
          good(own.after) && replyOf(own.after).includes("a very dark green"),
          summary(own.after).slice(-300),
        );
        const several = yield* answered(
          a,
          order([ask("Which ones?", { multiple: true })]),
          ([question]) => ({
            [question!.id]: [valueOf(question, "Red"), valueOf(question, "Blue")],
          }),
        );
        yield* push(
          "Several choices reach the model",
          several.questions[0]?.multiSelect === true &&
            good(several.after) &&
            replyOf(several.after).includes("Red, Blue"),
          `${several.questions.length} questions; ${summary(several.after).slice(-300)}`,
        );

        yield* client["orchestration.dispatchCommand"]({
          type: "thread.interaction-mode.set",
          ...(yield* command(a)),
          interactionMode: "plan",
        });
        const planned = yield* answered(a, order([ask("In a plan?")]), ([question]) => ({
          [question!.id]: valueOf(question, "Red"),
        }));
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.interaction-mode.set",
          ...(yield* command(a)),
          interactionMode: "default",
        });
        yield* push(
          "A plan can ask too",
          good(planned.after) && replyOf(planned.after).includes("Red"),
          summary(planned.after).slice(-300),
        );

        // A question that a turn waits for has no other way to be dismissed.
        const { after: dismissed, questions: shown } = yield* answered(
          a,
          order([ask("Dismissed?")]),
          ([question]) => ({ [question!.id]: "" }),
        );
        const afterDismissal = yield* send(client, a, "hi");
        const stopped = yield* Effect.scoped(
          Effect.gen(function* () {
            const { before, questions } = yield* openQuestion(a, order([ask("Stopped?")]));
            shown.push(...questions);
            yield* stop(a);
            return yield* settled(a, before);
          }),
        );
        const afterStop = yield* send(client, a, "hi");
        const open = (projection: Projection) =>
          projection.runtimeRequests.filter(({ status }) => status === "pending").length;
        yield* push(
          "A dismissed question and a stopped one leave none open, and the thread goes on after each",
          shown.length === 2 &&
            [dismissed, stopped].every((projection) => open(projection) === 0) &&
            // OpenCode ends the turn itself then.
            lastRun(dismissed)?.status === "cancelled" &&
            lastRun(stopped)?.status === "interrupted" &&
            good(afterDismissal) &&
            good(afterStop),
          `${shown.length} shown; dismissed: ${lastRun(dismissed)?.status}, ${open(dismissed)} open; stopped: ${lastRun(stopped)?.status}, ${open(stopped)} open; then ${summary(afterStop).slice(-100)}`,
        );
      });

      const longQuestion = Effect.gen(function* () {
        const a = yield* launch("hi", ALONE);
        let slept = false;
        const late = yield* answered(
          a,
          order([ask("After a while?"), ["work_shell", { command: "echo went-on" }]]),
          ([question]) => ({ [question!.id]: valueOf(question, "Red") }),
          Effect.gen(function* () {
            slept = yield* awaitHibernated(client, a);
            // Longer than an idle session stays.
            yield* Effect.sleep("12 seconds");
          }).pipe(Effect.orDie),
        );
        yield* push(
          "A question can stay open for longer than idle VMs and sessions do: its answer arrives, and the thread's VM wakes for the next tool",
          slept &&
            good(late.after) &&
            replyOf(late.after).includes("Red") &&
            replyOf(late.after).includes("went-on"),
          `the thread's VM slept: ${slept}; ${summary(late.after).slice(-300)}`,
        );
      });

      const wake = Effect.gen(function* () {
        const a = yield* launch(order([background("echo begun; sleep 25; exit 3")]), ALONE);
        const started = yield* read(a);
        const agentGone = yield* recordOf(loginVmId(ALONE)).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("500 millis"),
            until: (record) => record === undefined,
          }),
          Effect.timeoutOption("20 seconds"),
        );
        const workRuns = (yield* recordOf(VmId.make(a))) !== undefined;
        const during = yield* read(a);
        const change = yield* Effect.exit(
          client["orchestration.dispatchCommand"]({
            type: "thread.tool-overrides.set",
            ...(yield* command(a)),
            toolOverrides: { mcpServers: { "vm-prove": false } },
          }),
        );
        const refusal = Exit.isFailure(change) ? Cause.pretty(change.cause) : "none";
        yield* push(
          "While a command runs, the thread's MCP servers can't be changed, which would end it",
          refusal.includes("still running background") && listed(yield* read(a)).length === 1,
          `refusal: ${refusal.slice(0, 300)}; listed ${listed(yield* read(a)).length}`,
        );
        const woken = yield* settled(a, started);
        const slept = yield* awaitHibernated(client, a);
        const message = wakesOf(woken);
        yield* push(
          "A background command is listed and keeps the thread's VM awake, not the agent's; its end wakes the thread once, and then the VM sleeps",
          listed(started).length === 1 &&
            Option.isSome(agentGone) &&
            workRuns &&
            listed(during).length === 1 &&
            good(woken) &&
            message.length === 1 &&
            message[0]!.text.includes("ended with exit code 3") &&
            message[0]!.summary.includes("sleep 25") &&
            listed(yield* read(a)).length === 0 &&
            slept,
          `listed ${listed(started).length}, then ${listed(during).length}; the agent's VM ended: ${Option.isSome(agentGone)}, the thread's ran: ${workRuns}; woken by ${message.map(({ text, summary }) => `${text} (${summary})`).join(" | ")}; slept: ${slept}`,
        );
      });

      const together = Effect.gen(function* () {
        const a = yield* launch(
          order([
            background("sleep 0.5"),
            background("sleep 8"),
            background("sleep 8; exit 1"),
            ["work_shell", { command: "sleep 2; echo next" }],
          ]),
        );
        const first = yield* read(a);
        const woken = yield* settled(a, first);
        yield* Effect.sleep("5 seconds");
        const last = yield* read(a);
        const [message = { text: "" }] = wakesOf(last);
        yield* push(
          "A command that ends during the turn is told there and wakes nobody; two that end together are one wake",
          replyOf(first).includes("ended with exit code 0") &&
            listed(first).length === 2 &&
            good(woken) &&
            last.runs.length === 2 &&
            wakesOf(last).length === 1 &&
            message.text.split("\n- ").length === 3,
          `${last.runs.length} runs; in the turn: ${replyOf(first).slice(-300)}; the wake: ${message.text}`,
        );
      });

      const stoppedWake = Effect.gen(function* () {
        const a = yield* launch(order([background("sleep 4")]));
        const before = yield* read(a);
        const [id = "none"] = idsIn(replyOf(before));
        const told = () =>
          models.seen.filter(
            ({ prompt }) => prompt.includes(VM_COMMANDS_ENDED) && prompt.includes(`- ${id} `),
          ).length;
        yield* read(a).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("20 millis"),
            until: ({ runs }) => runs.length > 1 && runs.at(-1)!.status === "running",
          }),
          Effect.timeout("30 seconds"),
        );
        yield* stop(a);
        const stopped = yield* settled(a, before);
        const toldByWake = told();
        const next = yield* send(client, a, "hi");
        const toldNext = told() - toldByWake;
        const again = yield* send(client, a, order([background("sleep 3")]));
        const woken = yield* settled(a, again);
        yield* push(
          "After a wake that was stopped before its turn, the next message tells what it had to, and later commands wake the thread",
          lastRun(stopped)?.status === "interrupted" &&
            toldByWake === 0 &&
            good(next) &&
            toldNext > 0 &&
            woken.runs.length === again.runs.length + 1 &&
            good(woken),
          `the wake: ${lastRun(stopped)?.status}, told ${toldByWake}; next message told ${toldNext}; then ${woken.runs.length - again.runs.length} turns more`,
        );
      });

      const lateMessage = Effect.gen(function* () {
        const a = yield* launch("hi", LINGERS);
        const isEnding = Effect.sync(() => models.reports.includes(ENDING)).pipe(
          Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (ending) => ending }),
          Effect.timeoutOption("1 minute"),
        );
        const ending = Option.isSome(yield* isEnding);
        const after = yield* send(client, a, "hi");
        yield* push(
          "A message that comes while the idle agent ends is answered by the next one",
          ending && good(after),
          `ending: ${ending}; ${summary(after).slice(-300)}`,
        );
      });

      const renewal = Effect.gen(function* () {
        const a = yield* launch("hi", RENEWS);
        const ended = recordOf(loginVmId(RENEWS)).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("200 millis"),
            until: (record) => record === undefined,
          }),
          Effect.timeoutOption("30 seconds"),
          Effect.map(Option.isSome),
        );
        yield* ended;
        const before = account.renewals.length;
        // An agent renews as it starts, and gives its turn up after half a minute without an answer.
        account.hold();
        yield* send(client, a, "hi");
        const asked = account.waiting() > 0;
        // Longer than an idle agent stays.
        yield* Effect.sleep("15 seconds");
        const stayed = (yield* recordOf(loginVmId(RENEWS))) !== undefined;
        account.release();
        const gone = yield* ended;
        const after = yield* send(client, a, "hi");
        yield* push(
          "An idle agent that renews its sign-in ends only after that, and the new sign-in is kept",
          asked &&
            stayed &&
            gone &&
            good(after) &&
            account.renewals.length > before + 1 &&
            account.refused.length === 0,
          `asked: ${asked}; stayed: ${stayed}, then ended: ${gone}; ${account.renewals.length - before} renewals, refused: ${account.refused.join() || "none"}; ${summary(after).slice(-200)}`,
        );
      });

      const ways = {
        "Stop of the thread": stop,
        work_shell_stop: Effect.fnUntraced(function* (threadId: ThreadId) {
          const [id = ""] = idsIn(replyOf(yield* read(threadId)));
          yield* send(client, threadId, order([["work_shell_stop", { id }]]));
        }),
        "Stop VM": (threadId: ThreadId) => client["threads.stopVm"]({ threadId }),
        "Delete VM": (threadId: ThreadId) => client["threads.deleteVm"]({ threadId }),
        archiving: (threadId: ThreadId) =>
          Effect.flatMap(command(threadId), (fields) =>
            client["orchestration.dispatchCommand"]({ type: "thread.archive", ...fields }),
          ),
      };
      const endings = Effect.forEach(
        Object.entries(ways),
        ([way, end]) =>
          checked(
            way,
            Effect.gen(function* () {
              const a = yield* launch(order([background("exec sleep 4321")]));
              const before = listed(yield* read(a)).length;
              yield* end(a);
              const cleared = yield* until(a, (now) => listed(now).length === 0, "20 seconds");
              const { runs } = cleared;
              yield* Effect.sleep("6 seconds");
              const after = yield* read(a);
              const quiet = after.runs.length === runs.length && wakesOf(after).length === 0;
              const next = way === "archiving" ? undefined : yield* send(client, a, look);
              yield* push(
                `After ${way} no command is listed or runs, and none wakes the thread`,
                before === 1 &&
                  listed(after).length === 0 &&
                  quiet &&
                  (next === undefined || (good(next) && replyOf(next).includes("none"))),
                `listed ${before}, then ${listed(after).length}; ${after.runs.length - runs.length} turns more; ${next === undefined ? "" : summary(next).slice(-250)}`,
              );
            }),
          ),
        { concurrency: 3, discard: true },
      );

      // Nobody can read a deleted thread, so its VM and its model are looked at.
      const deleted = Effect.gen(function* () {
        const a = yield* launch(order([background("exec sleep 4321")]));
        const before = yield* read(a);
        const [id = "none"] = idsIn(replyOf(before));
        yield* client["orchestration.dispatchCommand"]({
          type: "thread.delete",
          ...(yield* command(a)),
        });
        const gone = yield* recordOf(VmId.make(a)).pipe(
          Effect.repeat({
            schedule: Schedule.spaced("200 millis"),
            until: (record) => record === undefined,
          }),
          Effect.timeoutOption("20 seconds"),
        );
        yield* Effect.sleep("6 seconds");
        const told = models.seen.filter(
          ({ prompt }) => prompt.includes(VM_COMMANDS_ENDED) && prompt.includes(id),
        );
        yield* push(
          "Deleting a thread ends its command with its VM, and no turn is started for it",
          listed(before).length === 1 && Option.isSome(gone) && told.length === 0,
          `listed ${listed(before).length}; VM gone: ${Option.isSome(gone)}; told ${told.length} times`,
        );
      });

      const killed = Effect.gen(function* () {
        const a = yield* launch(order([background("exec sleep 4321")]));
        const before = yield* read(a);
        yield* stopVm(VmId.make(a));
        const woken = yield* settled(a, before);
        yield* push(
          "When the thread's VM dies, its command is no longer listed and the thread is woken once to hear it",
          listed(before).length === 1 &&
            listed(woken).length === 0 &&
            good(woken) &&
            wakesOf(woken).length === 1 &&
            wakesOf(woken)[0]!.text.includes("ended with its VM"),
          `${wakesOf(woken).map(({ text }) => text)}; ${summary(woken).slice(-200)}`,
        );
      });

      yield* Console.log("Asking, and leaving commands running...");
      yield* Effect.all(
        [
          checked("questions", questions),
          checked("a long question", longQuestion).pipe(Effect.andThen(checked("a wake", wake))),
          checked("commands that end together", together),
          endings,
          checked("a dead VM", killed),
          checked("a stopped wake", stoppedWake),
          checked("a late message", lateMessage),
          checked("a slow renewal", renewal),
          checked("deletion", deleted),
        ],
        { concurrency: 6, discard: true },
      );

      // What the server leaves open as it ends.
      const [asking, running] = yield* Effect.all([launch("hi"), launch("hi")], { concurrency: 2 });
      yield* send(client, running, order([background("exec sleep 4321")]));
      yield* openQuestion(asking, order([ask("Still there?")]));
      // Until the agent rests, and only the command is left.
      yield* Effect.sleep("12 seconds");
      return { asking, running, before: yield* read(running) };
    }),
  );

  yield* server.child
    .kill({ killSignal: "SIGTERM", forceKillAfter: "30 seconds" })
    .pipe(Effect.ignore);
  yield* Console.log("Starting the server again...");
  const next = yield* start("opencode-waits-server-2.log", {
    VM_PROVE_COMMAND_HOLD_SECONDS: String(SHORT_HOLD_SECONDS),
  });
  const lost = yield* Effect.scoped(
    Effect.gen(function* () {
      const { client, projectId } = yield* openProject(next, openCode.fixtures.other);
      const { read, until, launchIn, command, settled, endedByRestart } = on(client);
      const launch = launchIn(projectId);

      const restarted = Effect.gen(function* () {
        const idle = (projection: Projection) =>
          projection.runs.every(({ status }) => status !== "running" && status !== "queued");
        const asking = yield* until(kept.asking, idle);
        const question = asking.runtimeRequests.find(({ status }) => status === "pending");
        if (question !== undefined) {
          yield* client["orchestration.dispatchCommand"]({
            type: "runtime-request.respond",
            ...(yield* command(kept.asking)),
            requestId: question.id,
            answers: Object.fromEntries(
              asking.turnItems.flatMap((item) =>
                item.type === "user_input_request"
                  ? item.questions.map(({ id }) => [id, "late answer"] as const)
                  : [],
              ),
            ),
          });
        }
        const answered = yield* settled(kept.asking, asking);
        const told = models.seen.some(({ prompt }) => prompt.includes("late answer"));
        yield* push(
          "After a server restart a question can still be answered, which starts a turn as with every provider",
          good(answered) && told,
          `question: ${question?.responseCapability.type}, answer told: ${told}, ${summary(answered).slice(-150)}`,
        );
        const { ok, detail } = yield* endedByRestart(kept.running, kept.before);
        yield* push(
          "After a server restart no command is listed or runs, and the next message tells the agent, without a turn of its own",
          ok,
          detail,
        );
      });
      const paused = Effect.gen(function* () {
        // It counts only the time that it runs.
        const count = "for i in $(seq 9); do sleep 1; done; exit 7";
        const a = yield* launch(order([background(count)]));
        const before = yield* read(a);
        const slept = yield* awaitHibernated(client, a);
        const during = yield* read(a);
        const spoke = yield* send(client, a, "hi");
        const woken = yield* settled(a, spoke);
        yield* push(
          "A command that runs for longer than a VM is held pauses with it, is still listed, goes on with the next turn, and its end is told",
          slept &&
            listed(before).length === 1 &&
            listed(during).length === 1 &&
            good(woken) &&
            wakesOf(woken).length === 1 &&
            wakesOf(woken)[0]!.text.includes("exit code 7") &&
            listed(woken).length === 0,
          `slept: ${slept}; listed ${listed(during).length}; ${wakesOf(woken).map(({ text }) => text)}`,
        );
      });
      const leavePaused = Effect.gen(function* () {
        const a = yield* launch(order([background("exec sleep 4321")]));
        yield* awaitHibernated(client, a);
        return { a, before: yield* read(a) };
      });
      const [, , pausedOne] = yield* Effect.all(
        [checked("a restart", restarted), checked("a pause", paused), leavePaused],
        { concurrency: 3 },
      );
      const a = yield* launch(order([background("exec sleep 4321")]));
      return { "a paused": pausedOne, "a running": { a, before: yield* read(a) } };
    }),
  );

  yield* next.child.kill({ killSignal: "SIGKILL" }).pipe(Effect.ignore);
  yield* Console.log("Starting the server after it was killed...");
  const last = yield* start("opencode-waits-server-3.log");
  yield* Effect.scoped(
    Effect.gen(function* () {
      const { endedByRestart } = on(yield* openClient(last));
      yield* Effect.forEach(
        Object.entries(lost),
        ([which, { a, before }]) =>
          checked(
            `${which} command of a killed server`,
            Effect.gen(function* () {
              const { ok, detail } = yield* endedByRestart(
                a,
                before,
                // A VM that hibernated still has it, until the guest sees that no server wants it.
                which === "a paused" ? 40 : 1,
              );
              yield* push(
                `After the server was killed, ${which} command isn't listed and doesn't stay, and the next message tells the agent`,
                ok,
                detail,
              );
            }),
          ),
        { concurrency: 2, discard: true },
      );
    }),
  );
});
