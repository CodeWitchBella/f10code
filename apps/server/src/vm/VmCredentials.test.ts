import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { VmId } from "@t3tools/contracts/vm";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeThread,
  messageUpdatedEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VmBranches } from "./VmBranches.ts";
import * as VmCredentials from "./VmCredentials.ts";
import * as VmGivenCredentials from "./VmGivenCredentials.ts";

const START = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
const projectId = ProjectId.make("project-vm");
const inVm = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(ThreadId.make(id), START, { projectId, isolation: "vm", ...overrides });
const thread = inVm("thread");
const VM = VmId.make(thread.id);
const task = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  inVm(id, {
    creationSource: "mcp",
    lineage: {
      parentThreadId: thread.id,
      relationshipToParent: "subagent",
      rootThreadId: thread.id,
    },
    ...overrides,
  });
const member = task("member", { vmId: VM });
const elsewhere = task("elsewhere", { vmId: VmId.make("elsewhere") });
const HOSTS = Array.from({ length: 9 }, (_, index) => `api${index}.example.com`);

const layerStores = Layer.mergeAll(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
).pipe(Layer.provide(SqlitePersistence.layerMemory));
const layerBranches = Layer.effect(
  VmBranches,
  Effect.map(VmBranches, (branches) => ({
    ...branches,
    remoteHosts: () => Effect.succeed(["git.example.com"]),
  })),
);
const layerTest = VmCredentials.layer.pipe(
  Layer.provideMerge(VmGivenCredentials.layer),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-credentials-" })),
  Layer.provide(layerBranches),
  Layer.provide(
    ServerSettings.layerTest({
      vmNetworkAllowlist: ["*.example.com"],
      vmNetworkCredentials: { "npm.example.com": { scheme: "bearer", value: "npm" } },
    }),
  ),
  Layer.provideMerge(layerStores),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const create = Effect.fnUntraced(function* (threads: ReadonlyArray<OrchestrationV2AppThread>) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  for (const each of threads) {
    yield* projections.apply(threadCreatedEvent(`created:${each.id}`, each));
  }
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 1,
    eventId: EventId.make("created:project"),
    aggregateKind: "project",
    aggregateId: projectId,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    occurredAt: "2026-12-26T00:00:00.000Z",
    payload: {
      projectId,
      title: "Project",
      workspaceRoot: "/projects/vm",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-26T00:00:00.000Z",
      updatedAt: "2026-12-26T00:00:00.000Z",
    },
  });
  yield* TestClock.setTime(DateTime.toEpochMillis(START));
});
const ask = (
  asking: OrchestrationV2AppThread,
  host: string,
  card: Effect.Effect<"saved" | "declined" | "cancelled" | "timed_out">,
) =>
  VmCredentials.VmCredentials.pipe(
    Effect.flatMap((credentials) => credentials.ask(asking, host, card)),
    Effect.catchTags({ VmCredentialRefusedError: ({ reason }) => Effect.succeed(reason) }),
  );
const cancelled = Effect.succeed("cancelled" as const);

it.effect("lets a VM ask one thing at a time, and its agents and their tasks five in an hour", () =>
  Effect.gen(function* () {
    yield* create([thread, member, elsewhere]);
    expect(yield* ask(thread, "api.example.net", cancelled)).toBe("blocked");
    expect(yield* ask(thread, "npm.example.com", cancelled)).toBe("already-there");
    expect(yield* ask(thread, "git.example.com", cancelled)).toBe("git-host");

    const answer = yield* Deferred.make<"cancelled">();
    const opened = yield* Deferred.make<void>();
    const waiting = yield* Deferred.succeed(opened, undefined).pipe(
      Effect.andThen(Deferred.await(answer)),
      (card) => ask(thread, HOSTS[0]!, card),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(opened);
    expect(yield* ask(member, HOSTS[1]!, cancelled)).toBe("open");
    // A card that is interrupted, as when the guest hangs up, leaves the VM free to ask again.
    yield* Fiber.interrupt(waiting);
    for (const asking of [member, elsewhere, thread, elsewhere]) {
      expect(yield* ask(asking, HOSTS[1]!, cancelled)).toBe("cancelled");
    }
    for (const asking of [thread, member, elsewhere]) {
      expect(yield* ask(asking, HOSTS[2]!, cancelled)).toBe("rate");
    }
    yield* TestClock.adjust("61 minutes");
    expect(yield* ask(thread, HOSTS[2]!, cancelled)).toBe("cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("doesn't ask again about a host the user declined until they write", () =>
  Effect.gen(function* () {
    yield* create([thread, member, elsewhere]);
    const credentials = yield* VmCredentials.VmCredentials;
    // Recorded when the user answers: the guest can hang up before its call hears of it.
    yield* credentials.declined(elsewhere.id, HOSTS[0]!);
    let asked = false;
    const card = Effect.sync(() => {
      asked = true;
      return "cancelled" as const;
    });
    for (const asking of [thread, member, elsewhere]) {
      expect(yield* ask(asking, HOSTS[0]!, card)).toBe("declined");
    }
    expect(asked).toBe(false);
    yield* TestClock.adjust("1 minute");
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* projections.apply(
      messageUpdatedEvent(
        EventId.make("wrote"),
        makeMessage(thread.id, MessageId.make("wrote"), yield* DateTime.now, { role: "user" }),
      ),
    );
    expect(yield* ask(member, HOSTS[0]!, card)).toBe("cancelled");
    expect(asked).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("gives a credential to the VM's threads alone, for as long as the VM has it", () =>
  Effect.gen(function* () {
    yield* create([thread, member, elsewhere]);
    const credentials = yield* VmCredentials.VmCredentials;
    const given = yield* VmGivenCredentials.VmGivenCredentials;
    const give = (threadId: ThreadId, host: string, value = "hunter2") =>
      credentials.give({
        threadId,
        asked: { host, scheme: "bearer", reason: "" },
        values: [[undefined, value]],
      });
    const refusal = (threadId: ThreadId, host: string, value?: string) =>
      give(threadId, host, value).pipe(
        Effect.flip,
        Effect.map(({ reason }) => reason),
      );

    // Checked again on answering, for what changed since the card opened.
    expect(yield* refusal(thread.id, "api.example.net")).toBe("vm_host_blocked");
    expect(yield* refusal(thread.id, "npm.example.com")).toBe("vm_credential_exists");
    expect(yield* refusal(thread.id, HOSTS[0]!, "a\r\nX-Other: b")).toBe("vm_credential_invalid");
    // A host may send a header like this back, and the guest chose it.
    for (const [name, sends] of [
      ["Origin", false],
      ["X-Request-Id", false],
      ["Idempotency-Key", false],
      ["Sec-WebSocket-Key", false],
      ["Access-Control-Api-Key", false],
      ["X-CSRF-Access-Token", false],
      ["Surrogate-Key", false],
      ["X-API-Key", true],
      ["PRIVATE-TOKEN", true],
      ["Ocp-Apim-Subscription-Key", true],
      ["Authorization", true],
    ] as const) {
      const host = HOSTS[8]!;
      const answered = yield* credentials
        .give({
          threadId: thread.id,
          asked: { host, scheme: "header", name, reason: "" },
          values: [[undefined, "hunter2"]],
        })
        .pipe(
          Effect.as(true),
          Effect.catchTags({ SecretRequestError: () => Effect.succeed(false) }),
        );
      expect([name, answered]).toEqual([name, sends]);
      yield* given.remove(VM, [host]);
    }
    expect(yield* given.list(VM)).toEqual([]);

    yield* give(member.id, HOSTS[0]!);
    expect(yield* refusal(thread.id, HOSTS[0]!, "other")).toBe("vm_credential_exists");
    const kept = [{ host: HOSTS[0], credential: { scheme: "bearer", value: "hunter2" } }];
    expect(yield* given.list(VM)).toEqual(kept);
    expect(yield* given.list(VmId.make(elsewhere.id))).toEqual([]);
    expect(yield* ask(thread, HOSTS[0]!, cancelled)).toBe("already-there");
    expect(yield* ask(elsewhere, HOSTS[0]!, cancelled)).toBe("cancelled");

    yield* given.remove(VM, [HOSTS[0]!]);
    expect(yield* ask(thread, HOSTS[0]!, cancelled)).toBe("cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps given credentials over a restart, and no file of a deleted VM's", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { secretsDir } = yield* ServerConfig.ServerConfig;
    const started = <A, E>(use: Effect.Effect<A, E>) =>
      use.pipe(
        Effect.provide(VmGivenCredentials.layer.pipe(Layer.provide(ServerSecretStore.layer))),
      );
    const credential = { scheme: "bearer", value: "hunter2" } as const;
    const service = VmGivenCredentials.VmGivenCredentials;
    yield* started(
      Effect.flatMap(service, (given) => given.give(VM, { host: HOSTS[0]!, credential })),
    );
    expect(yield* started(Effect.flatMap(service, (given) => given.list(VM)))).toEqual([
      { host: HOSTS[0], credential },
    ]);
    yield* started(Effect.flatMap(service, (given) => given.forget(VM)));
    expect((yield* fs.readDirectory(secretsDir)).filter((name) => name.includes("given"))).toEqual(
      [],
    );
    expect(yield* started(Effect.flatMap(service, (given) => given.list(VM)))).toEqual([]);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-credentials-" }).pipe(
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
