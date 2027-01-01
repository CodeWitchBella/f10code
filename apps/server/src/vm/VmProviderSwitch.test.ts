import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import * as Fixtures from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { makeVmLoginRecipes, VmLoginRecipes } from "./VmLoginAgents.ts";

const CLAUDE = ProviderDriverKind.make("claudeAgent");
const CODEX = ProviderDriverKind.make("codex");
const ACP = ProviderDriverKind.make("acpRegistry");
const instances = {
  claudeAgent: CLAUDE,
  claude_work: CLAUDE,
  codex: CODEX,
  opencode: ACP,
  opencode_work: ACP,
  copilot: ACP,
};
const recipe = (agent: string) => ({
  agent,
  drive: Effect.succeed(""),
  hosts: [],
  toolOf: () => undefined,
});
const recipes = makeVmLoginRecipes(
  new Map([
    ["opencode", recipe("opencode")],
    ["opencode_work", recipe("opencode")],
    ["copilot", recipe("copilot")],
  ]),
);

const layer = ProviderReplayHarness.layerWithRegistry(
  { name: "vm-provider-switch" },
  ProviderAdapterRegistry.layerFromAdapters(
    Object.entries(instances).map(([id, driver]) => ({
      instanceId: ProviderInstanceId.make(id),
      driver,
      getCapabilities: () => Effect.die("unused"),
      planSelectionTransition: () => Effect.die("unused"),
      openSession: () => Effect.die("unused"),
    })),
  ),
  { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
);

/** A thread on `from` that has had a message, in the VM of `owner`. */
const startedThread = (
  id: string,
  owner: string,
  now: DateTime.Utc,
  from: keyof typeof instances,
) => {
  const threadId = ThreadId.make(id);
  const providerInstanceId = ProviderInstanceId.make(from);
  return [
    Fixtures.threadCreatedEvent(
      `event:${id}`,
      Fixtures.makeThread(threadId, now, {
        projectId: ProjectId.make("project:switch"),
        isolation: "vm",
        vmId: VmId.make(owner),
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "model" },
      }),
      now,
    ),
    Fixtures.providerThreadUpdatedEvent(
      `event:provider:${id}`,
      Fixtures.makeProviderThread(threadId, ProviderThreadId.make(`provider:${id}`), now, {
        driver: instances[from],
        providerInstanceId,
      }),
    ),
    Fixtures.messageUpdatedEvent(
      `event:message:${id}`,
      Fixtures.makeMessage(threadId, MessageId.make(`message:${id}`), now, { role: "user" }),
    ),
  ];
};

// The rule lets this one through, and the next check stops it: no instance is set up here.
const PASSED = /"\w+_work" cannot run there/;

it.effect.each([
  { vm: "one thread's", from: "claudeAgent", to: "codex", refusal: /set up for its first agent/ },
  { vm: "one thread's", from: "claudeAgent", to: "claude_work", refusal: PASSED },
  { vm: "one thread's", from: "opencode", to: "copilot", refusal: /set up for its first agent/ },
  { vm: "one thread's", from: "opencode", to: "opencode_work", refusal: PASSED },
  { vm: "a shared", from: "claudeAgent", to: "codex", refusal: /all use one provider instance/ },
  {
    vm: "a shared",
    from: "claudeAgent",
    to: "claude_work",
    refusal: /all use one provider instance/,
  },
] as const)("$vm VM of $from asked for $to", ({ vm, from, to, refusal }) =>
  Effect.gen(function* () {
    const events = yield* EventSink.EventSinkV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const now = yield* DateTime.now;
    yield* events.write({
      events: [
        ...startedThread("thread:first", "thread:first", now, from),
        ...(vm === "a shared" ? startedThread("thread:second", "thread:first", now, from) : []),
      ],
    });
    const exit = yield* Effect.exit(
      orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("command:switch"),
        threadId: ThreadId.make("thread:first"),
        modelSelection: { instanceId: ProviderInstanceId.make(to), model: "model" },
      }),
    );
    const outcome = Exit.isFailure(exit) ? String(exit.cause) : "allowed";
    assert.match(outcome, refusal);
  }).pipe(Effect.provide(layer), Effect.provideService(VmLoginRecipes, recipes)),
);
