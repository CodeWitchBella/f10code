/**
 * What the agents of a VM may do on the project's forge, with the user's account. Any process in the
 * guest can call the tools as any of the VM's threads, so the repository, and what a pull request is
 * opened from, come from the server's own records and never from the call.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PullRequestCheck, PullRequestListState } from "@t3tools/contracts/pullRequest";
import {
  SourceControlFailureReason,
  SourceControlProviderKind,
} from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { threadVmId, type VmForgeAccess, type VmId } from "@t3tools/contracts/vm";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import { SshClientArgs } from "@t3tools/ssh/appIdentity";
import {
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestPage,
  type ProviderCheckLog,
  type ProviderDiffSlice,
  type ProviderHeadChangeRequest,
  type ProviderListCursor,
  type PullRequestProviderError,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { sshHostNameOf } from "../project/RepositoryIdentityResolver.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as PullRequestProviderRegistry from "../pullRequest/PullRequestProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  threadPullRequestKeyOf,
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "../sourceControl/threadPullRequests.ts";
import { accessNow } from "./VmAccess.ts";
import { VmBranches } from "./VmBranches.ts";
import { VmGivenCredentials } from "./VmGivenCredentials.ts";
import { makeVmRootOf, vmTreeOf } from "./VmMembers.ts";
import { VM_WATCH_LIMIT, VM_WATCH_WAKE_LIMIT } from "./vmPullRequestWatch.ts";

const GITHUB = SourceControlProviderKind.make("github");
const HOST = "github.com";
const SSH_HOSTS: ReadonlySet<string | undefined> = new Set([HOST, "ssh.github.com"]);

/** Each for a VM and those made for its tasks together: they all spend the user's own quota. */
const WINDOW = Duration.hours(1);
const CALLS_PER_WINDOW = 200;
const OPENS_PER_WINDOW = 10;
/**
 * Reads that a guest prompts of the server, by what its commands say they did or by a push. More, or
 * the same pull request again sooner, waits for the server's own next look.
 */
const PROMPTS_PER_WINDOW = 100;
const PROMPT_SPACING = Duration.seconds(30);
/**
 * Links that commands' output adds, which the server then goes on reading for as long as they are
 * open. A pull request the user or T3 Code linked is none of them.
 */
const LINKS_PER_WINDOW = 20;
const OPEN_LINKS = 50;
const CALLS_AT_ONCE = 2;
/** For the whole server: a log is up to 16 MB before its end is cut out. */
const LOGS_AT_ONCE = 2;
/** The failing checks whose logs one call reads. */
const LOGS_PER_CALL = 3;
const FORGE_TEXT_MAX_LENGTH = 500;
/**
 * For the parts of opening one that a guest can't interrupt, so that they end and free its slot.
 * The first is above the 30 s a request has, which may be sent again with another sign-in.
 */
const OPEN_TIMEOUT = Duration.seconds(90);
const OPEN_STEP_TIMEOUT = Duration.seconds(30);

const SIGN_IN =
  "Tell the user, who can sign in to GitHub in Settings → Source control & issues. Don't ask for a token here.";

export class VmForgeRefusedError extends Schema.TaggedError<VmForgeRefusedError>()(
  "VmForgeRefusedError",
  {
    reason: Schema.Literals([
      "off",
      "read-only",
      "no-remote",
      "several-remotes",
      "other-forge",
      "no-branch",
      "not-pushed",
      "head-gone",
      "head-elsewhere",
      "same-branch",
      "no-base",
      "no-default-base",
      "no-answer",
      "no-pull-request",
      "no-check",
      "elsewhere",
      "calls",
      "opens",
      "watches",
      "wakes",
      "unavailable",
      "forge",
    ]),
    /** The branch, check or watches it is about. */
    about: Schema.optionalKey(Schema.String),
    forge: Schema.optionalKey(SourceControlFailureReason),
    detail: Schema.optionalKey(Schema.String),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message(): string {
    const name = this.about ?? "";
    switch (this.reason) {
      case "off":
        return "Refused: the user turned pull requests off for this VM. If the work needs them, tell the user, who can change Forge in this thread's VM access.";
      case "read-only":
        return "Not opened: this VM may read pull requests, but not open them. Push the branch and tell the user it is ready. They can open the pull request, or allow it under Forge in this thread's VM access.";
      case "no-remote":
        return "This project has no Git remote, so it has no pull requests.";
      case "several-remotes":
        return "The project has several Git remotes and none is called origin, so T3 Code can't tell which one has its pull requests. Tell the user, who can name one origin.";
      case "other-forge":
        return "This project's repository isn't on github.com, the only place where T3 Code reads and opens pull requests for threads in a VM. Push the branch and tell the user, who can open the pull request.";
      case "no-branch":
        return "Not opened: T3 Code has no branch for this thread that it may open a pull request from. Tell the user.";
      case "not-pushed":
        return `Not opened: a pull request is opened from this thread's branch, ${name}, and this VM hasn't pushed it. Commit your work on ${name}, run \`git push origin ${name}\`, then call this again. Work on another branch: tell the user, who can open its pull request.`;
      case "head-gone":
        return `Not opened: ${name} is no longer on the remote. Push it again, then call this again.`;
      case "head-elsewhere":
        return "Not opened: this thread's branch is pushed to a repository that isn't on github.com. Tell the user, who can open the pull request.";
      case "same-branch":
        return `Not opened: ${name} would be merged into itself. This thread works on the branch that the pull request would go to. Tell the user.`;
      case "no-base":
        return `Not opened: the project's repository has no branch ${name}. \`base\` is a branch that is on the remote, without origin/. Leave it out for the default branch.`;
      case "no-default-base":
        return "Not opened: T3 Code couldn't tell the repository's default branch. Pass `base`.";
      case "no-answer":
        return "Not opened: the project's Git remote didn't answer. Try again.";
      case "no-pull-request":
        return "This thread's branch has no pull request. Pass `number`, or find one with pull_request_list.";
      case "no-check":
        return `No check has that name. ${name}`;
      case "elsewhere":
        return "GitHub answered with pull requests of another repository, so none are shown. If the project's repository was renamed or moved, tell the user, who can set the new address of its Git remote.";
      case "calls":
        return `Refused: this VM's agents and their tasks made ${CALLS_PER_WINDOW} pull request calls within the last hour, the most allowed. Go on without them, or end your turn and say what you wait for.`;
      case "opens":
        return `Not opened: this VM's agents and their tasks tried to open ${OPENS_PER_WINDOW} pull requests within the last hour, the most allowed. Tell the user which branches are ready.`;
      case "watches":
        return `Not watched: this VM's agents and their tasks watch ${VM_WATCH_LIMIT} pull requests, the most at once. ${name === "" ? "This thread watches none of them." : `This thread watches ${name}: stop one you no longer need with unwatch_pull_request.`}`;
      case "wakes":
        return `Not watched: T3 Code woke this thread ${VM_WATCH_WAKE_LIMIT} times for pull requests since the user last wrote, the most allowed. Tell the user where the work stands. You can watch again once they wrote.`;
      case "unavailable":
        return "T3 Code couldn't read this thread's project. Try again.";
      case "forge":
        switch (this.forge) {
          case "missing-tool":
            return `T3 Code has no GitHub sign-in on the user's computer. ${SIGN_IN}`;
          case "unauthenticated":
            return `GitHub no longer accepts the sign-in that T3 Code has on the user's computer. ${SIGN_IN}`;
          case "forbidden":
            return "GitHub refused: the user's account or its token may not do this in the project's repository. Tell the user.";
          case "rate-limited":
            return "The GitHub limit of the user's account is used up for now. Go on without it, and try again later.";
          case "not-found":
            return "GitHub found nothing: the project's repository has no such pull request, has pull requests turned off, or can't be seen by the user's account. Check the number with pull_request_list, or tell the user.";
          default:
            return `GitHub couldn't do this. ${this.detail ?? ""}`.trim();
        }
    }
  }
}

const isRefusal = Schema.is(VmForgeRefusedError);

export interface VmPullRequestRef {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export class VmForge extends Context.Reference<{
  /**
   * Whether the server may read this pull request now to tell a thread's agent about it: the VM has
   * that access, and it is in the project's repository. `unknown` permits nothing either.
   */
  readonly mayRead: (
    threadId: ThreadId,
    pullRequest: ThreadPullRequestKey,
  ) => Effect.Effect<"yes" | "no" | "unknown">;
  readonly list: (
    threadId: ThreadId,
    input: {
      readonly state: PullRequestListState;
      readonly limit: number;
      readonly query?: string | undefined;
      readonly cursor?: ProviderListCursor | undefined;
    },
  ) => Effect.Effect<ProviderChangeRequestPage, VmForgeRefusedError>;
  /** A pull request of the project's repository; without a number, the one of the thread's branch. */
  readonly read: (
    threadId: ThreadId,
    input: {
      readonly number?: number | undefined;
      readonly diff?: { readonly cursor?: string | undefined } | undefined;
    },
  ) => Effect.Effect<
    {
      readonly pullRequest: VmPullRequestRef;
      readonly detail: ProviderChangeRequestDetail;
      readonly activity: ProviderChangeRequestActivity;
      readonly diff: ProviderDiffSlice | undefined;
    },
    VmForgeRefusedError
  >;
  readonly checkLogs: (
    threadId: ThreadId,
    input: {
      readonly number?: number | undefined;
      readonly check?: string | undefined;
      readonly tailLines: number;
    },
  ) => Effect.Effect<
    {
      readonly pullRequest: VmPullRequestRef;
      readonly checks: ReadonlyArray<ProviderCheckLog>;
      /** Every check of the pull request, so an empty `checks` can say why. */
      readonly all: ReadonlyArray<PullRequestCheck>;
    },
    VmForgeRefusedError
  >;
  /**
   * Whether the server may read a pull request now because something in the VM prompts it. Limited
   * for a VM and those of its tasks together, since a guest decides how often. `wait` holds until
   * the same pull request may be read again, instead of refusing. The two `reader`s of one ended
   * `command` share its read, whichever asks first.
   */
  readonly promptRead: (
    threadId: ThreadId,
    pullRequest: ThreadPullRequestKey,
    options?: {
      readonly wait?: boolean;
      readonly command?: { readonly id: string; readonly reader: "links" | "watches" };
    },
  ) => Effect.Effect<boolean>;
  /**
   * Whether to link a pull request that the output of a command in the VM names. It may be of any
   * repository, as for a thread on the host, but a guest can claim any it likes, so only so many.
   */
  readonly mayLink: (
    threadId: ThreadId,
    pullRequest: ThreadPullRequestKey,
  ) => Effect.Effect<boolean>;
  /**
   * Has `start` watch a pull request, given what was just read of it. The server then reads its
   * checks. Not for one that ended, nor beyond the VM's limits.
   */
  readonly watch: <A, E>(
    threadId: ThreadId,
    input: { readonly number?: number | undefined },
    start: (
      pullRequest: VmPullRequestRef,
      detail: ProviderChangeRequestDetail,
    ) => Effect.Effect<A, E>,
  ) => Effect.Effect<
    {
      readonly pullRequest: VmPullRequestRef;
      readonly detail: ProviderChangeRequestDetail;
      /** Undefined for one that ended. */
      readonly started: A | undefined;
    },
    E | VmForgeRefusedError
  >;
  /**
   * Opens a pull request from the thread's branch, which this VM pushed, or answers with the open
   * one it has, left as it is. Once the request to open one can go out, a caller that leaves stops
   * neither it nor `opened`, or a guest could have one opened that the user isn't shown.
   */
  readonly open: (
    threadId: ThreadId,
    input: {
      readonly title: string;
      readonly body: string;
      readonly base?: string | undefined;
      readonly draft: boolean;
    },
    opened: (pullRequest: VmPullRequestRef) => Effect.Effect<void>,
  ) => Effect.Effect<
    {
      readonly pullRequest: VmPullRequestRef;
      readonly found: ProviderHeadChangeRequest;
      readonly created: boolean;
    },
    VmForgeRefusedError
  >;
}>("t3/vm/VmForge", {
  // Fails closed, like the VM runtime.
  defaultValue: () => {
    const refuse = () => Effect.fail(new VmForgeRefusedError({ reason: "unavailable" }));
    return {
      mayRead: () => Effect.succeed("no"),
      promptRead: () => Effect.succeed(false),
      mayLink: () => Effect.succeed(false),
      list: refuse,
      read: refuse,
      checkLogs: refuse,
      watch: refuse,
      open: refuse,
    };
  },
}) {}

const rank: Record<VmForgeAccess, number> = { off: 0, read: 1, "open-pull-requests": 2 };

const refusedByForge = (error: PullRequestProviderError) =>
  new VmForgeRefusedError({
    reason: "forge",
    ...(error.reason === "failed"
      ? // The others' texts can name the user's accounts and settings.
        { detail: error.detail.slice(0, FORGE_TEXT_MAX_LENGTH) }
      : { forge: error.reason }),
    cause: error,
  });

const failing = ({ status }: PullRequestCheck) => status === "failure" || status === "cancelled";

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const given = yield* VmGivenCredentials;
  const branches = yield* VmBranches;
  const providers = yield* PullRequestProviderRegistry.PullRequestProviderRegistry;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const sshClientArgs = yield* SshClientArgs;
  const logs = yield* Semaphore.make(LOGS_AT_ONCE);
  const rootOf = yield* makeVmRootOf;

  // By the first VM of a tree. Counted before the work, so a call that fails counts too.
  const uses = new Map<
    VmId,
    {
      calls: ReadonlyArray<number>;
      opens: ReadonlyArray<number>;
      prompts: ReadonlyArray<{
        readonly at: number;
        readonly pullRequest: string;
        readonly command: string | undefined;
        readonly readers: ReadonlySet<string>;
      }>;
      links: ReadonlyArray<{ readonly at: number; readonly link: string }>;
      readonly gate: Semaphore.Semaphore;
      /** Two starts must not both count the watches before either is one. */
      readonly watching: Semaphore.Semaphore;
    }
  >();
  const usesOf = (root: VmId) => {
    const known = uses.get(root);
    if (known !== undefined) return known;
    const fresh = {
      calls: [],
      opens: [],
      prompts: [],
      links: [],
      gate: Semaphore.makeUnsafe(CALLS_AT_ONCE),
      watching: Semaphore.makeUnsafe(1),
    };
    uses.set(root, fresh);
    return fresh;
  };
  const take = Effect.fnUntraced(function* (root: VmId, kind: "calls" | "opens", limit: number) {
    const now = yield* Clock.currentTimeMillis;
    const used = usesOf(root);
    const recent = used[kind].filter((at) => at > now - Duration.toMillis(WINDOW));
    if (recent.length >= limit) return yield* new VmForgeRefusedError({ reason: kind });
    used[kind] = [...recent, now];
  });

  const unavailable = (cause: unknown) => new VmForgeRefusedError({ reason: "unavailable", cause });
  const requireAccess = Effect.fn("VmForge.requireAccess")(
    function* (threadId: ThreadId, needed: VmForgeAccess) {
      const forge = (yield* accessNow(threadId))?.forge ?? "off";
      if (rank[forge] < rank[needed]) {
        return yield* new VmForgeRefusedError({ reason: forge === "off" ? "off" : "read-only" });
      }
    },
    Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
    Effect.provideService(VmGivenCredentials, given),
    Effect.mapError((cause) => (isRefusal(cause) ? cause : unavailable(cause))),
  );

  /**
   * The github.com repository of a remote. `repositoryAt` takes an SSH alias like `github-work` for
   * github.com, which may be a GitHub Enterprise host's, so ssh's own config decides.
   */
  const gitHubRepository = Effect.fn("VmForge.gitHubRepository")(
    function* (at: { readonly host: string; readonly repository: string } | null, address: string) {
      if (at?.host !== HOST) return undefined;
      if (isSshRemoteUrl(address) && !SSH_HOSTS.has(parseGitRemoteHost(address)?.hostname)) {
        const hostName = yield* sshHostNameOf(address);
        if (hostName === undefined) return yield* unavailable("ssh named no host for the remote.");
        if (!SSH_HOSTS.has(hostName)) return undefined;
      }
      return at.repository;
    },
    Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
    Effect.provideService(SshClientArgs, sshClientArgs),
  );

  /** The project's repository, and what a pull request of the thread's branch would be from. */
  const locate = Effect.fn("VmForge.locate")(function* (threadId: ThreadId) {
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unavailable));
    if (thread === null || thread.deletedAt !== null || thread.isolation !== "vm") {
      return yield* unavailable("The thread is gone, or in no VM.");
    }
    const project = yield* projects.get(thread.projectId).pipe(Effect.mapError(unavailable));
    if (Option.isNone(project)) return yield* unavailable("The project is gone.");
    const cwd = project.value.workspaceRoot;
    const vmId = threadVmId(thread);
    const ends = yield* branches
      .pullRequestEnds({ cwd, vmId, branch: thread.branch ?? "" })
      .pipe(Effect.mapError(unavailable));
    if (ends.kind !== "remote") {
      return yield* new VmForgeRefusedError({
        reason: ends.kind === "none" ? "no-remote" : "several-remotes",
      });
    }
    const api = yield* providers.get(GITHUB);
    if (api?.repositoryAt === undefined) return yield* unavailable("GitHub is off.");
    const repository = yield* gitHubRepository(api.repositoryAt(ends.address), ends.address);
    if (repository === undefined) return yield* new VmForgeRefusedError({ reason: "other-forge" });
    const head = thread.branch === null || ends.head.kind !== "branch" ? undefined : ends.head;
    return {
      threadBranch: thread.branch ?? "",
      vmId,
      api,
      ref: { cwd, repository, host: HOST },
      head: head && {
        ...head,
        repository:
          head.address === ends.address
            ? repository
            : yield* gitHubRepository(api.repositoryAt(head.address), head.address),
      },
    };
  });
  type Place = Effect.Success<ReturnType<typeof locate>>;

  const identity = (
    place: Place,
    { number, url }: { readonly number: number; readonly url: string },
  ): VmPullRequestRef => ({ host: HOST, repository: place.ref.repository, number, url });

  /** Runs a call within the VM's access and limits. */
  const call = Effect.fn("VmForge.call")(function* <A, E = never>(
    threadId: ThreadId,
    needed: VmForgeAccess,
    use: (place: Place, root: VmId) => Effect.Effect<A, E | VmForgeRefusedError>,
  ) {
    yield* requireAccess(threadId, needed);
    const thread = yield* projections.findThread(threadId).pipe(Effect.mapError(unavailable));
    if (thread === null) return yield* unavailable("The thread is gone.");
    const root = yield* rootOf(threadVmId(thread)).pipe(Effect.mapError(unavailable));
    yield* take(root, "calls", CALLS_PER_WINDOW);
    return yield* usesOf(root).gate.withPermit(
      // Again after the wait, which can be long.
      requireAccess(threadId, needed).pipe(
        Effect.andThen(locate(threadId)),
        Effect.flatMap((place) => use(place, root)),
      ),
    );
  });

  const findByHead = (place: Place) => {
    const { api, ref, head } = place;
    return head?.repository === undefined || api.findChangeRequestByHead === undefined
      ? Effect.succeed(null)
      : api
          .findChangeRequestByHead({
            ...ref,
            head: { repository: head.repository, branch: head.branch },
          })
          .pipe(Effect.mapError(refusedByForge));
  };

  const numberOf = Effect.fnUntraced(function* (place: Place, number: number | undefined) {
    if (number !== undefined) return number;
    const found = yield* findByHead(place);
    if (found === null) return yield* new VmForgeRefusedError({ reason: "no-pull-request" });
    return found.number;
  });

  /** Refuses a thread another watch that its VM has no place for. */
  const requireWatchPlace = Effect.fn("VmForge.requireWatchPlace")(function* (
    threadId: ThreadId,
    vmId: VmId,
    pullRequest: VmPullRequestRef,
  ) {
    if ((yield* projections.countPullRequestWakes(threadId)) >= VM_WATCH_WAKE_LIMIT) {
      return yield* new VmForgeRefusedError({ reason: "wakes" });
    }
    const { threads } = yield* vmTreeOf(vmId).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );
    const watched = (yield* projections.getThreadsWithPullRequests()).flatMap((thread) =>
      threads.has(thread.id)
        ? visibleThreadPullRequests(thread.pullRequests ?? []).flatMap((link) =>
            link.watch === undefined ? [] : [{ link, own: thread.id === threadId }],
          )
        : [],
    );
    const own = watched.flatMap(({ link, own }) => (own ? [link] : []));
    if (
      watched.length >= VM_WATCH_LIMIT &&
      !own.some((link) => threadPullRequestKeysEqual(link, pullRequest))
    ) {
      return yield* new VmForgeRefusedError({
        reason: "watches",
        about: own.map(({ number }) => `#${number}`).join(", "),
      });
    }
  });

  return {
    // The user's own quota isn't spent by asking, so this is outside the VM's limits.
    mayRead: Effect.fn("VmForge.mayRead")(function* (threadId, { host, repository, number }) {
      return yield* requireAccess(threadId, "read").pipe(
        Effect.andThen(locate(threadId)),
        Effect.map(({ ref }) =>
          threadPullRequestKeysEqual(
            { host, repository, number },
            { host: ref.host, repository: ref.repository, number },
          )
            ? ("yes" as const)
            : ("no" as const),
        ),
        Effect.catchTags({
          VmForgeRefusedError: ({ reason }) =>
            Effect.succeed(reason === "unavailable" ? ("unknown" as const) : ("no" as const)),
        }),
      );
    }),

    list: Effect.fn("VmForge.list")(function (threadId, input) {
      return call(threadId, "read", ({ api, ref }) =>
        api.listChangeRequests({ ...ref, ...input, involvement: "all", viewer: "" }).pipe(
          Effect.mapError(refusedByForge),
          Effect.filterOrFail(
            // A second barrier behind the quoting of the search. Without `continues` the rows are
            // the repository's own listing, which also works under a name it had before.
            ({ continues, items }) =>
              !continues ||
              items.every(({ url }) =>
                url
                  .toLowerCase()
                  .startsWith(`https://${HOST}/${ref.repository}/pull/`.toLowerCase()),
              ),
            () => new VmForgeRefusedError({ reason: "elsewhere" }),
          ),
        ),
      );
    }),

    read: Effect.fn("VmForge.read")(function (threadId, input) {
      return call(threadId, "read", (place) =>
        Effect.gen(function* () {
          const { api, ref } = place;
          const target = { ...ref, number: yield* numberOf(place, input.number) };
          const [detail, activity, diff] = yield* Effect.all(
            [
              api.getChangeRequest(target),
              api.getChangeRequestActivity(target, "conversation"),
              input.diff === undefined
                ? Effect.undefined
                : api.getDiff({ ...target, cursor: input.diff.cursor }),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.mapError(refusedByForge));
          return { pullRequest: identity(place, detail), detail, activity, diff };
        }),
      );
    }),

    checkLogs: Effect.fn("VmForge.checkLogs")(function (threadId, input) {
      return call(threadId, "read", (place) =>
        Effect.gen(function* () {
          const { api, ref } = place;
          const target = { ...ref, number: yield* numberOf(place, input.number) };
          const detail = yield* api.getChangeRequest(target).pipe(Effect.mapError(refusedByForge));
          const pullRequest = identity(place, detail);
          const named = input.check?.trim().toLowerCase();
          const matches = detail.checks.filter((check) =>
            named === undefined ? failing(check) : check.name.toLowerCase() === named,
          );
          if (named !== undefined && matches.length === 0) {
            const names = detail.checks.map(({ name }) => name).join(", ");
            return yield* new VmForgeRefusedError({
              reason: "no-check",
              about: names === "" ? "It has no checks." : `Its checks: ${names.slice(0, 2_000)}`,
            });
          }
          const readLogs = api.getCheckLogs;
          if (readLogs === undefined) return yield* unavailable("The provider reads no logs.");
          // One after another, each within the server's bound on logs held at once.
          const read = yield* Effect.forEach(matches.slice(0, LOGS_PER_CALL), (check) =>
            logs.withPermit(
              readLogs({ ...ref, checks: [check], tailLines: input.tailLines }).pipe(
                Effect.mapError(refusedByForge),
              ),
            ),
          );
          return {
            pullRequest,
            all: detail.checks,
            checks: [
              ...read.flat(),
              ...matches.slice(LOGS_PER_CALL).map(({ name, url }) => ({
                name,
                url,
                log: null,
                truncated: false,
                detail: "Not read, to keep the reply short. Ask for this check by name.",
              })),
            ],
          };
        }),
      );
    }),

    promptRead: Effect.fn("VmForge.promptRead")(
      function* (threadId, pullRequest, options) {
        const thread = yield* projections.findThread(threadId);
        if (thread === null) return false;
        const used = usesOf(yield* rootOf(threadVmId(thread)));
        const key = threadPullRequestKeyOf(pullRequest);
        while (true) {
          const now = yield* Clock.currentTimeMillis;
          used.prompts = used.prompts.filter(({ at }) => at > now - Duration.toMillis(WINDOW));
          const last = used.prompts.findLast((prompt) => prompt.pullRequest === key);
          const command = options?.command;
          if (
            command !== undefined &&
            last?.command === command.id &&
            !last.readers.has(command.reader)
          ) {
            const readers = new Set([...last.readers, command.reader]);
            used.prompts = used.prompts.map((prompt) =>
              prompt === last ? { ...last, readers } : prompt,
            );
            return true;
          }
          if (used.prompts.length >= PROMPTS_PER_WINDOW) return false;
          const wait = last === undefined ? 0 : last.at + Duration.toMillis(PROMPT_SPACING) - now;
          if (wait <= 0) {
            used.prompts = [
              ...used.prompts,
              {
                at: now,
                pullRequest: key,
                command: command?.id,
                readers: new Set(command === undefined ? [] : [command.reader]),
              },
            ];
            return true;
          }
          if (options?.wait !== true) return false;
          yield* Effect.sleep(wait);
        }
      },
      Effect.catch((cause) =>
        Effect.logWarning("a VM's prompted pull request read was left out", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    ),

    mayLink: Effect.fn("VmForge.mayLink")(
      function* (threadId, pullRequest) {
        const thread = yield* projections.findThread(threadId);
        if (thread === null) return false;
        const used = usesOf(yield* rootOf(threadVmId(thread)));
        const keyOf = (id: ThreadId, key: ThreadPullRequestKey) =>
          `${id}\0${threadPullRequestKeyOf(key)}`;
        const link = keyOf(threadId, pullRequest);
        const linked = (yield* projections.getThreadsWithPullRequests()).flatMap((each) =>
          visibleThreadPullRequests(each.pullRequests ?? []).map((known) => ({
            key: keyOf(each.id, known),
            open: known.snapshot?.state !== "merged" && known.snapshot?.state !== "closed",
          })),
        );
        if (linked.some(({ key }) => key === link)) return true;
        const open = new Set(linked.flatMap(({ key, open }) => (open ? [key] : [])));
        const now = yield* Clock.currentTimeMillis;
        const since = now - Duration.toMillis(WINDOW);
        used.links = used.links.filter((each) => each.at > since || open.has(each.link));
        const recent = used.links.filter(({ at }) => at > since);
        if (recent.length >= LINKS_PER_WINDOW || used.links.length >= OPEN_LINKS) return false;
        used.links = [...used.links, { at: now, link }];
        return true;
      },
      Effect.catch((cause) =>
        Effect.logWarning("a link that a VM's command claimed was left out", { cause }).pipe(
          Effect.as(false),
        ),
      ),
    ),

    watch: Effect.fn("VmForge.watch")(function (threadId, input, start) {
      return call(threadId, "read", (place, root) =>
        Effect.gen(function* () {
          const detail = yield* place.api
            .getChangeRequest({ ...place.ref, number: yield* numberOf(place, input.number) })
            .pipe(Effect.mapError(refusedByForge));
          const pullRequest = identity(place, detail);
          if (detail.state !== "open") return { pullRequest, detail, started: undefined };
          const started = yield* usesOf(root).watching.withPermit(
            requireWatchPlace(threadId, place.vmId, pullRequest).pipe(
              Effect.mapError((cause) => (isRefusal(cause) ? cause : unavailable(cause))),
              Effect.andThen(start(pullRequest, detail)),
            ),
          );
          return { pullRequest, detail, started };
        }),
      );
    }),

    open: Effect.fn("VmForge.open")(function (threadId, input, opened) {
      return call(threadId, "open-pull-requests", (place, root) =>
        Effect.gen(function* () {
          const { api, ref, head } = place;
          const { cwd, repository } = ref;
          const refuse = (reason: VmForgeRefusedError["reason"], about?: string) =>
            new VmForgeRefusedError({ reason, ...(about === undefined ? {} : { about }) });
          if (head === undefined) return yield* refuse("no-branch");
          if (!head.pushed) return yield* refuse("not-pushed", place.threadBranch);
          if (head.repository === undefined) return yield* refuse("head-elsewhere");
          const from = { repository: head.repository, branch: head.branch };
          const openRequest = api.openChangeRequest;
          if (openRequest === undefined) return yield* unavailable("The provider opens none.");
          yield* take(root, "opens", OPENS_PER_WINDOW);
          const openOne = Effect.map(findByHead(place), (found) =>
            found?.state === "open"
              ? { pullRequest: identity(place, found), found, created: false }
              : undefined,
          );
          const existing = yield* openOne;
          if (existing !== undefined) {
            yield* opened(existing.pullRequest);
            return existing;
          }

          const base =
            input.base ??
            (yield* branches.defaultBranch(cwd).pipe(Effect.mapError(unavailable)))?.branch;
          if (base === undefined) return yield* refuse("no-default-base");
          if (base === head.branch && repository.toLowerCase() === from.repository.toLowerCase()) {
            return yield* refuse("same-branch", base);
          }
          const [headThere, baseThere] = yield* Effect.all(
            [
              branches.onRemote({ cwd, branch: head.branch, pushedTo: head.remote }),
              branches.onRemote({ cwd, branch: base }),
            ],
            { concurrency: "unbounded" },
          ).pipe(Effect.mapError(unavailable));
          if (headThere === undefined || baseThere === undefined) return yield* refuse("no-answer");
          if (!headThere) return yield* refuse("head-gone", place.threadBranch);
          if (!baseThere) return yield* refuse("no-base", base);

          const step = Effect.timeoutOrElse({
            duration: OPEN_STEP_TIMEOUT,
            orElse: () => Effect.fail(unavailable("It took too long.")),
          });
          return yield* requireAccess(threadId, "open-pull-requests").pipe(
            step,
            Effect.andThen(
              openRequest({
                ...ref,
                head: from,
                base,
                title: input.title,
                body: input.body,
                draft: input.draft,
              }).pipe(
                Effect.mapError(refusedByForge),
                Effect.timeoutOrElse({
                  duration: OPEN_TIMEOUT,
                  orElse: () =>
                    Effect.fail(
                      new VmForgeRefusedError({
                        reason: "forge",
                        detail: "It didn't answer in time.",
                      }),
                    ),
                }),
                Effect.map((found) => ({
                  pullRequest: identity(place, found),
                  found,
                  created: true,
                })),
                // Another call, or the user, can have opened it in between, or this one unanswered.
                Effect.catch((error) =>
                  Effect.flatMap(Effect.option(step(openOne)), (known) =>
                    Option.isSome(known) && known.value !== undefined
                      ? Effect.succeed(known.value)
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
            Effect.tap(({ pullRequest }) =>
              opened(pullRequest).pipe(Effect.timeoutOption(OPEN_STEP_TIMEOUT)),
            ),
            Effect.uninterruptible,
          );
        }),
      );
    }),
  } satisfies Context.Service.Shape<typeof VmForge>;
});

export const layer = Layer.effect(VmForge, make);
