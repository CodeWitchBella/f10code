import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { type VmForgeAccess, VmId } from "@t3tools/contracts/vm";
import {
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderHeadChangeRequest,
  type PullRequestProviderApi,
  PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProcessRunner from "../processRunner.ts";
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
    rows: [] as ReadonlyArray<ProviderChangeRequest>,
    bySearch: true,
    sshHostName: "github.com" as string | undefined,
    wakes: 0,
    beforeOpen: Effect.void as Effect.Effect<void>,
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
    // Like the real one, it takes an alias for github.com.
    repositoryAt: (address) => {
      const [, ssh, https = "", repository = ""] =
        /^(?:(git@github-work):|https:\/\/([^/]+)\/)(.+)\.git$/u.exec(address) ?? [];
      const host = ssh === undefined ? https : "github.com";
      return host.includes("github") ? { host, repository } : null;
    },
    listChangeRequests: (input) =>
      answer("list", input, {
        items: world.rows,
        truncated: false,
        continues: world.bySearch,
      }),
    findChangeRequestByHead: (input) =>
      Effect.suspend(() => answer("find", input, world.open ?? null)),
    getChangeRequest: (input) =>
      answer("get", input, {
        ...pr({ number: input.number }),
        checks: [],
      } as unknown as ProviderChangeRequestDetail),
    openChangeRequest: (input) =>
      Effect.andThen(
        Effect.suspend(() => world.beforeOpen),
        answer("open", input, pr({ headBranch: input.head.branch, baseBranch: input.base })),
      ),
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
        Layer.succeed(ProcessRunner.ProcessRunner, {
          run: () =>
            Effect.sync(() => ({
              stdout: `user git\nhostname ${world.sshHostName}\n`,
              stderr: "",
              code: ChildProcessSpawner.ExitCode(world.sshHostName === undefined ? 255 : 0),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            })),
        }),
      ),
      Layer.provide(
        Layer.succeed(
          PullRequestProviderRegistry.PullRequestProviderRegistry,
          PullRequestProviderRegistry.fromProviders([api as PullRequestProviderApi]),
        ),
      ),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.effect(
            ProjectionStore.ProjectionStoreV2,
            Effect.map(ProjectionStore.ProjectionStoreV2, (projections) => ({
              ...projections,
              countPullRequestWakes: () => Effect.sync(() => world.wakes),
            })),
          ).pipe(Layer.provide(ProjectionStore.layer), Layer.provide(NodeCrypto.layerDigest)),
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
  const opened: Array<number> = [];
  const open = (from: OrchestrationV2AppThread, base?: string) =>
    forge.open(
      from.id,
      { title: "--title", body: "@/etc/passwd $(id)", base, draft: false },
      ({ number }) => Effect.sync(() => void opened.push(number)),
    );
  return {
    world,
    calls,
    opened,
    open,
    /** As the engine links what a command claimed. */
    link: (from: OrchestrationV2AppThread, number: number, state: "open" | "merged" = "open") =>
      run(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          const { thread: current } = yield* projections.getThreadProjection(from.id);
          const at = "2026-12-26T00:00:00.000Z";
          yield* projections.apply({
            ...threadCreatedEvent(`link:${from.id}:${number}:${state}`, {
              ...current,
              pullRequests: [
                ...(current.pullRequests ?? []).filter((link) => link.number !== number),
                {
                  host: "gitlab.example.com",
                  repository: "other/repo",
                  number,
                  url: `https://gitlab.example.com/other/repo/-/merge_requests/${number}`,
                  source: "created",
                  linkedAt: at,
                  snapshot: {
                    state,
                    title: "x",
                    headBranch: "x",
                    baseBranch: "main",
                    isDraft: false,
                    updatedAt: at,
                    syncedAt: at,
                    closedAt: null,
                    mergedAt: null,
                  },
                  stack: null,
                },
              ],
            }),
            type: "thread.metadata-updated",
          });
        }).pipe(Effect.orDie),
      ),
    /** Watches as the engine would: the thread's link then has a watch. */
    tryWatch: (from: OrchestrationV2AppThread, number: number) =>
      reasonOf(
        forge.watch(from.id, { number }, ({ host, repository, url }) =>
          run(
            Effect.gen(function* () {
              const projections = yield* ProjectionStore.ProjectionStoreV2;
              const { thread: current } = yield* projections.getThreadProjection(from.id);
              const at = "2026-12-26T00:00:00.000Z";
              yield* projections.apply({
                ...threadCreatedEvent(`watch:${from.id}:${number}`, {
                  ...current,
                  pullRequests: [
                    ...(current.pullRequests ?? []).filter((link) => link.number !== number),
                    {
                      host,
                      repository,
                      number,
                      url,
                      source: "agent",
                      linkedAt: at,
                      snapshot: null,
                      stack: null,
                      watch: {
                        startedAt: at,
                        headSha: null,
                        failedChecks: [],
                        passed: false,
                        passedChecks: [],
                        remarksThrough: at,
                        remarkIds: [],
                        conflicting: false,
                        wakes: 0,
                      },
                    },
                  ],
                }),
                type: "thread.metadata-updated",
              });
            }).pipe(Effect.orDie),
          ),
        ),
      ),
    promptRead: (
      from: OrchestrationV2AppThread,
      number: number,
      wait = false,
      command?: { readonly id: string; readonly reader: "links" | "watches" },
    ) =>
      forge.promptRead(
        from.id,
        { host: "github.com", repository: "acme/web", number },
        { wait, ...(command && { command }) },
      ),
    mayLink: (from: OrchestrationV2AppThread, number: number) =>
      forge.mayLink(from.id, { host: "gitlab.example.com", repository: "other/repo", number }),
    mayRead: (from: OrchestrationV2AppThread, repository: string, host = "github.com") =>
      forge.mayRead(from.id, { host, repository, number: 7 }),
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

it.effect("finishes opening one when the guest hangs up, so the user is shown it", () =>
  Effect.gen(function* () {
    const { world, calls, opened, open, tryOpen } = yield* setup();
    const asked = yield* Deferred.make<void>();
    const answered = yield* Deferred.make<void>();
    world.beforeOpen = Effect.andThen(Deferred.succeed(asked, undefined), Deferred.await(answered));
    const call = yield* Effect.forkChild(open(thread));
    yield* Deferred.await(asked);
    const leaving = yield* Effect.forkChild(Fiber.interrupt(call), { startImmediately: true });
    yield* Deferred.succeed(answered, undefined);
    yield* Fiber.join(leaving);
    expect(calls.at(-1)?.name).toBe("open");
    expect(opened).toEqual([7]);

    // One that GitHub never answers ends as well, and frees its place among the calls at once.
    const waiting = yield* Deferred.make<void>();
    world.beforeOpen = Effect.andThen(Deferred.succeed(waiting, undefined), Effect.never);
    const stuck = yield* Effect.forkChild(
      Effect.all([tryOpen(thread), tryOpen(member)], { concurrency: 2 }),
    );
    yield* Deferred.await(waiting);
    yield* TestClock.adjust("90 seconds");
    expect(yield* Fiber.join(stuck)).toEqual(["forge", "forge"]);
    world.beforeOpen = Effect.void;
    expect(yield* tryOpen(thread)).toBe("done");
  }).pipe(Effect.scoped),
);

it.effect("shows nothing of another repository, by a search or an SSH alias", () =>
  Effect.gen(function* () {
    const { world, calls, list, tryOpen, mayRead } = yield* setup();
    const row = (url: string): ProviderChangeRequest => ({
      ...pr({ url }),
      title: "Fix",
      author: null,
      mergeability: "unknown",
      additions: 1,
      deletions: 0,
      createdAt: "2026-12-26T00:00:00Z",
      updatedAt: "2026-12-26T00:00:00Z",
      reviewRequestLogins: [],
      labels: [],
    });
    world.rows = [row("https://github.com/Acme/Web/pull/7")];
    expect(yield* list(thread)).toBe("done");
    world.rows = [...world.rows, row("https://github.com/acme/web-secret/pull/1")];
    expect(yield* list(thread)).toBe("elsewhere");
    // The listing of a renamed repository has its new name.
    world.bySearch = false;
    expect(yield* list(thread)).toBe("done");

    world.address = world.pushAddress = "git@github-work:acme/web.git";
    expect(yield* list(thread)).toBe("done");
    // An ssh that fails says nothing about where the remote is.
    world.sshHostName = undefined;
    expect(yield* list(thread)).toBe("unavailable");
    expect(yield* mayRead(thread, "acme/web")).toBe("unknown");
    world.sshHostName = "github.example.com";
    const before = calls.length;
    expect([yield* list(thread), yield* tryOpen(thread)]).toEqual(["other-forge", "other-forge"]);
    world.address = "https://github.com/acme/web.git";
    expect(yield* tryOpen(thread)).toBe("head-elsewhere");
    expect(calls.length).toBe(before);
  }).pipe(Effect.scoped),
);

it.effect("goes by the VM's access as it is at each call", () =>
  Effect.gen(function* () {
    const { world, calls, list, tryOpen, mayRead, setAccess } = yield* setup();
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["done", "done"]);
    yield* setAccess("read");
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["done", "read-only"]);
    // A linked pull request can be anyone's, and the project's remote can change under a watch.
    expect(yield* mayRead(member, "Acme/Web")).toBe("yes");
    expect(yield* mayRead(member, "acme/other")).toBe("no");
    expect(yield* mayRead(member, "acme/web", "github.example.com")).toBe("no");
    world.address = "https://github.com/acme/other.git";
    expect(yield* mayRead(member, "acme/web")).toBe("no");
    world.address = "https://github.com/acme/web.git";
    yield* setAccess("off");
    const before = calls.length;
    expect([yield* list(member), yield* tryOpen(member)]).toEqual(["off", "off"]);
    expect(yield* mayRead(member, "acme/web")).toBe("no");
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

it.effect("lets a VM and those of its tasks watch five pull requests together", () =>
  Effect.gen(function* () {
    const { world, tryWatch, setAccess } = yield* setup();
    yield* setAccess("read");
    for (const number of [1, 2, 3]) expect(yield* tryWatch(thread, number)).toBe("done");
    expect(yield* tryWatch(member, 3)).toBe("done");
    const last = [tryWatch(elsewhere, 4), tryWatch(member, 5)];
    expect((yield* Effect.all(last, { concurrency: 2 })).toSorted()).toEqual(["done", "watches"]);
    // One it watches already takes no other place.
    expect([yield* tryWatch(thread, 1), yield* tryWatch(thread, 6)]).toEqual(["done", "watches"]);
    // Neither does one that is on already get around the limit of wakes.
    world.wakes = 20;
    expect(yield* tryWatch(thread, 1)).toBe("wakes");
    yield* setAccess("off");
    expect(yield* tryWatch(thread, 1)).toBe("off");
  }).pipe(Effect.scoped),
);

it.effect(
  "limits the reads that a VM and those of its tasks prompt, apart from the agent's own",
  () =>
    Effect.gen(function* () {
      const { list, promptRead } = yield* setup();
      expect(yield* promptRead(thread, 1)).toBe(true);
      // Again too soon, also from a task's own VM. Another pull request may be read.
      expect([yield* promptRead(elsewhere, 1), yield* promptRead(member, 2)]).toEqual([
        false,
        true,
      ]);
      const waiting = yield* Effect.forkChild(promptRead(thread, 1, true), {
        startImmediately: true,
      });
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(waiting)).toBe(true);
      for (let number = 3; number < 100; number++) yield* promptRead(elsewhere, number);
      expect([yield* promptRead(thread, 100), yield* promptRead(thread, 101, true)]).toEqual([
        false,
        false,
      ]);
      expect(yield* list(thread)).toBe("done");
      yield* TestClock.adjust("61 minutes");
      // What reads links and what reads watches share one read for a command, each once.
      const merge = (reader: "links" | "watches") =>
        promptRead(thread, 100, false, { id: "merge", reader });
      expect([yield* merge("links"), yield* merge("watches"), yield* merge("links")]).toEqual([
        true,
        true,
        false,
      ]);
    }).pipe(Effect.scoped),
);

it.effect("limits the links a VM's commands add, by the hour and by how many are open", () =>
  Effect.gen(function* () {
    const { mayLink, link } = yield* setup();
    // The user's own is not counted, and may always be claimed.
    yield* link(thread, 1000);
    const claim = (from: number, to: number) =>
      Effect.gen(function* () {
        let made = 0;
        for (let number = from; number < to; number++) {
          if (!(yield* mayLink(number % 2 === 0 ? thread : member, number))) continue;
          yield* link(number % 2 === 0 ? thread : member, number);
          made++;
        }
        return made;
      });
    expect(yield* claim(1, 26)).toBe(20);
    expect([yield* mayLink(thread, 1000), yield* mayLink(thread, 2)]).toEqual([true, true]);
    yield* TestClock.adjust("61 minutes");
    expect(yield* claim(100, 125)).toBe(20);
    yield* TestClock.adjust("61 minutes");
    expect(yield* claim(200, 225)).toBe(10);
    yield* TestClock.adjust("61 minutes");
    expect(yield* mayLink(thread, 300)).toBe(false);
    yield* link(thread, 2, "merged");
    expect(yield* mayLink(thread, 300)).toBe(true);
  }).pipe(Effect.scoped),
);
