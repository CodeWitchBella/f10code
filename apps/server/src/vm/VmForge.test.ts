import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EventId,
  type OrchestrationV2AppThread,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
  type VmForgeAccess,
  VmId,
} from "@t3tools/contracts";
import {
  type ProviderHeadChangeRequest,
  type PullRequestProviderApi,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { VmBranches, type VmPullRequestEnds } from "./VmBranches.ts";
import * as VmForge from "./VmForge.ts";
import * as VmGivenCredentials from "./VmGivenCredentials.ts";

const START = DateTime.makeUnsafe("2026-12-26T00:00:00.000Z");
const projectId = ProjectId.make("project-vm");
const inVm = (id: string, overrides: Partial<OrchestrationV2AppThread> = {}) =>
  makeThread(ThreadId.make(id), START, { projectId, isolation: "vm", branch: id, ...overrides });
const thread = inVm("thread");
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
const member = task("member", { vmId: VmId.make(thread.id) });
const elsewhere = task("elsewhere", { vmId: VmId.make("elsewhere") });

const pr = (overrides: Partial<ProviderHeadChangeRequest> = {}): ProviderHeadChangeRequest => ({
  number: 7,
  url: "https://github.com/acme/web/pull/7",
  state: "open",
  isDraft: false,
  headBranch: "thread",
  baseBranch: "main",
  ...overrides,
});

/** A forge and a project's Git, of which a test changes what it is about. */
const setup = Effect.fnUntraced(function* () {
  const calls: Array<{ readonly name: string; readonly input: object }> = [];
  const world = {
    address: "https://github.com/acme/web.git",
    pushAddress: "https://github.com/acme/web.git",
    several: false,
    pushed: new Set(["thread", "member", "elsewhere"]),
    onRemote: new Set(["main", "thread", "member", "elsewhere"]) as Set<string> | undefined,
    open: undefined as ProviderHeadChangeRequest | undefined,
    fails: undefined as PullRequestProviderError["reason"] | undefined,
  };
  const answer = <A>(name: string, input: object, value: A) =>
    Effect.suspend(() => {
      calls.push({ name, input });
      return world.fails === undefined
        ? Effect.succeed(value)
        : Effect.fail(
            new PullRequestProviderError({
              provider: SourceControlProviderKind.make("github"),
              operation: name,
              reason: world.fails,
              detail: "gh account isabella",
            }),
          );
    });
  const api: Partial<PullRequestProviderApi> = {
    kind: SourceControlProviderKind.make("github"),
    repositoryAt: (address) => {
      const [, host = "", repository = ""] = /^https:\/\/([^/]+)\/(.+)\.git$/u.exec(address) ?? [];
      return host.includes("github") ? { host, repository } : null;
    },
    listChangeRequests: (input) =>
      answer("list", input, { items: [], truncated: false, continues: true }),
    findChangeRequestByHead: (input) =>
      Effect.suspend(() => answer("find", input, world.open ?? null)),
    openChangeRequest: (input) =>
      answer("open", input, pr({ headBranch: input.head.branch, baseBranch: input.base })),
  };
  const layerBranches = Layer.effect(
    VmBranches,
    Effect.map(VmBranches, (branches) => ({
      ...branches,
      defaultBranch: () => Effect.succeed({ remote: "origin", branch: "main" }),
      pullRequestEnds: ({ branch }) =>
        Effect.sync((): VmPullRequestEnds =>
          world.several
            ? { kind: "several" }
            : {
                kind: "remote",
                address: world.address,
                head: {
                  kind: "branch",
                  remote: "origin",
                  address: world.pushAddress,
                  branch,
                  pushed: world.pushed.has(branch),
                },
              },
        ),
      onRemote: ({ branch }) => Effect.sync(() => world.onRemote?.has(branch)),
    })),
  );
  const context = yield* Layer.build(
    VmForge.layer.pipe(
      Layer.provideMerge(VmGivenCredentials.layer),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-vm-forge-" })),
      Layer.provide(layerBranches),
      Layer.provide(
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders([api as PullRequestProviderApi]),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(
        Layer.mergeAll(
          ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
          ProjectStore.layer,
        ).pipe(Layer.provide(SqlitePersistence.layerMemory)),
      ),
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
  );
  const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provide(context));
  yield* run(
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const each of [thread, member, elsewhere]) {
        yield* projections.apply(threadCreatedEvent(`created:${each.id}`, each));
      }
      yield* (yield* ProjectStore.ProjectStoreV2).apply({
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
    }),
  );
  yield* TestClock.setTime(DateTime.toEpochMillis(START));
  const forge = yield* run(VmForge.VmForge);
  const reasonOf = <A>(effect: Effect.Effect<A, VmForge.VmForgeRefusedError>) =>
    effect.pipe(
      Effect.as("done"),
      Effect.catch((error) => Effect.succeed(error.reason as string)),
    );
  const open = (from: OrchestrationV2AppThread, base?: string) =>
    forge.open(from.id, { title: "--title", body: "@/etc/passwd $(id)", base, draft: false });
  return {
    world,
    calls,
    forge,
    open,
    list: (from: OrchestrationV2AppThread) =>
      reasonOf(forge.list(from.id, { state: "open", limit: 30 })),
    tryOpen: (from: OrchestrationV2AppThread, base?: string) => reasonOf(open(from, base)),
    setAccess: (vmForgeAccess: VmForgeAccess) =>
      run(
        Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
          settings.updateSettings({ vmForgeAccess }),
        ),
      ),
  };
});

it.effect("opens one only from the thread's own pushed branch, in the project's repository", () =>
  Effect.gen(function* () {
    const { world, calls, open, tryOpen } = yield* setup();
    expect(yield* open(member, "thread")).toMatchObject({ created: true });
    // Guest text goes as it is, as data; everything else is the server's.
    expect(calls.at(-1)).toEqual({
      name: "open",
      input: {
        cwd: "/projects/vm",
        repository: "acme/web",
        host: "github.com",
        head: { repository: "acme/web", branch: "member" },
        base: "thread",
        title: "--title",
        body: "@/etc/passwd $(id)",
        draft: false,
      },
    });
    world.open = pr({ number: 9, baseBranch: "release" });
    expect(yield* open(thread)).toMatchObject({ created: false, found: { number: 9 } });
    world.open = undefined;

    const opened = () => calls.filter(({ name }) => name === "open").length;
    const before = opened();
    expect(yield* tryOpen(thread, "upstream:main")).toBe("no-base");
    expect(yield* tryOpen(thread, "thread")).toBe("same-branch");
    world.pushed.delete("thread");
    expect(yield* tryOpen(thread)).toBe("not-pushed");
    world.pushed.add("thread");
    world.onRemote?.delete("thread");
    expect(yield* tryOpen(thread)).toBe("head-gone");
    world.onRemote = undefined;
    expect(yield* tryOpen(thread)).toBe("no-answer");
    world.pushAddress = "https://git.example.com/acme/web.git";
    expect(yield* tryOpen(thread)).toBe("head-elsewhere");
    world.address = "https://github.example.com/acme/web.git";
    expect(yield* tryOpen(thread)).toBe("other-forge");
    world.several = true;
    expect(yield* tryOpen(thread)).toBe("several-remotes");
    expect(opened()).toBe(before);
  }).pipe(Effect.scoped),
);

it.effect("goes by the VM's access as it is at each call", () =>
  Effect.gen(function* () {
    const { calls, list, tryOpen, setAccess } = yield* setup();
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["done", "done"]);
    yield* setAccess("read");
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["done", "read-only"]);
    yield* setAccess("off");
    const before = calls.length;
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["off", "off"]);
    expect(calls.length).toBe(before);
  }).pipe(Effect.scoped),
);

it.effect("limits a VM and those of its tasks together, and counts what failed", () =>
  Effect.gen(function* () {
    const { world, calls, list, open, tryOpen } = yield* setup();
    world.fails = "not-found";
    const refused = yield* open(thread).pipe(Effect.flip);
    expect(refused.message).not.toContain("isabella");
    for (let attempt = 1; attempt < 10; attempt++) {
      expect(yield* tryOpen(attempt % 2 === 0 ? member : elsewhere)).toBe("forge");
    }
    expect(yield* tryOpen(thread)).toBe("opens");
    for (let attempt = 11; attempt < 200; attempt++) yield* list(elsewhere);
    const before = calls.length;
    expect(yield* list(member)).toBe("calls");
    expect(yield* tryOpen(member)).toBe("calls");
    expect(calls.length).toBe(before);
    world.fails = undefined;
    yield* TestClock.adjust("61 minutes");
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["done", "done"]);
  }).pipe(Effect.scoped),
);
