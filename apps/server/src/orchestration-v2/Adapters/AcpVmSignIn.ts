/**
 * The sign-in of an OpenCode instance, which happens in its login VM in OpenCode's own words: the user
 * sees its terminal and types into it. T3 Code keeps what it is signed in to and its models, to show
 * them without starting the VM. What is typed and shown goes to the user's client and nowhere else.
 */
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ProviderAuthMethod, ProviderSetupError } from "@t3tools/contracts/providerSetup";
import { ServerProviderModel } from "@t3tools/contracts/server";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { VM_GUEST_PROXY_ENV, type VmHandle, VmRuntime } from "@t3tools/vm-firecracker/runtime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ServerConfig from "../../config.ts";
import { OPENCODE_ENV } from "./AcpVmOpenCode.ts";
import {
  OPENCODE_SIGN_INS,
  OPENCODE_SIGNED_IN,
  openCodeAccountOf,
  openCodeSignInCommand,
} from "./AcpVmOpenCodeSignIn.ts";
import { AcpVmOpenCodeDrive } from "./AcpVmRegistry.ts";

/** A code for GitHub is good for this long. */
const SIGN_IN_TIMEOUT = Duration.minutes(15);
/** A client that reloads is back by then. */
const CLIENT_GONE = "30 seconds";
const LOOK_TIMEOUT = "90 seconds";
const MAX_TRANSCRIPT = 16_384;
const METHODS: ReadonlyArray<ProviderAuthMethod> = OPENCODE_SIGN_INS.map(
  ({ id, name, description }) => ({ id, name, description, type: "terminal" }),
);

const State = Schema.Struct({
  signedIn: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  models: Schema.Array(ServerProviderModel),
  /** Whether the models were asked for with those that need no account. */
  freeModels: Schema.Boolean,
  /** False when a sign-in can have been saved that `signedIn` doesn't have. */
  checked: Schema.Boolean,
});
type State = typeof State.Type;
const SavedState = Schema.fromJsonString(State);
const decodeState = Schema.decodeEffect(SavedState);
const encodeState = Schema.encodeEffect(SavedState);
const SIGNED_OUT: State = { signedIn: [], models: [], freeModels: false, checked: true };

const decodeSignedIn = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        name: Schema.String,
        connections: Schema.Array(
          Schema.Struct({ type: Schema.String, method: Schema.optionalKey(Schema.String) }),
        ),
      }),
    ),
  ),
);

const env = { ...VM_GUEST_PROXY_ENV, ...OPENCODE_ENV, OPENCODE_DISABLE_FREE_MODELS: "1" };

/** Another account doesn't change what new threads start with, as its models can cost by use. */
const withDefaultOf = (
  before: ReadonlyArray<ServerProviderModel>,
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> => {
  const kept = before.find(({ isDefault }) => isDefault === true)?.slug;
  return !models.some(({ slug }) => slug === kept)
    ? models
    : models.map(({ isDefault: _agents, ...model }) =>
        model.slug === kept ? { ...model, isDefault: true } : model,
      );
};

/** Ends a terminal's program however it takes that, and waits for it. */
const endTerminal = Effect.fn("AcpVmSignIn.endTerminal")(function* (
  terminal: PtyAdapter.PtyProcess,
  exited: Deferred.Deferred<number>,
) {
  for (const signal of ["SIGHUP", "SIGKILL"]) {
    if (yield* Deferred.isDone(exited)) return;
    terminal.kill(signal);
    yield* Deferred.await(exited).pipe(Effect.timeoutOption("3 seconds"));
  }
});

export const makeAcpVmSignIn = Effect.fn("AcpVmSignIn.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly freeModels: boolean;
  /** Asks OpenCode for them in the login VM. */
  readonly models: Effect.Effect<ReadonlyArray<ServerProviderModel>, { readonly message: string }>;
  /** Forgets what running agents said of the sign-in before. */
  readonly onChanged: Effect.Effect<void>;
  /** Fails the running turns with words for a sign-out. */
  readonly endAgents: Effect.Effect<void>;
}) {
  const { instanceId } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runtime = yield* VmRuntime;
  const drive = yield* AcpVmOpenCodeDrive;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const scope = yield* Effect.scope;
  const looking = yield* Semaphore.make(1);
  const file = path.join(baseDir, "vm", "sign-ins", `${encodeURIComponent(instanceId)}.json`);

  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId, operation, detail });

  const saved = yield* fs.readFileString(file).pipe(Effect.flatMap(decodeState), Effect.option);
  const hasVm = yield* runtime.hasLoginVm(instanceId);
  const state = yield* SubscriptionRef.make<State>(
    hasVm
      ? Option.getOrElse(saved, () => ({ ...SIGNED_OUT, checked: false }))
      : // What was on a disk that is gone must not count for the next one.
        { ...SIGNED_OUT, freeModels: Option.isSome(saved) && saved.value.freeModels },
  );
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const writing = yield* Semaphore.make(1);
  /** From before a sign-in's terminal opens until its VM was read after it. */
  let unread = false;
  /** While it is signed out or removed, and for good once it is removed or replaced. */
  let closed = false;
  let removed = false;
  const write = Effect.suspend(() => {
    const { checked, ...known } = SubscriptionRef.getUnsafe(state);
    return encodeState({ ...known, checked: checked && !unread });
  }).pipe(
    Effect.tap(() => fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })),
    Effect.flatMap((contents) => writeFileStringAtomically({ filePath: file, contents })),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not save what a provider is signed in to", {
        instanceId,
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.provideContext(context),
    Effect.when(Effect.sync(() => !removed)),
  );
  const save = (next: State) =>
    SubscriptionRef.set(state, next).pipe(
      Effect.andThen(write),
      (effect) => writing.withPermit(effect),
      Effect.andThen(options.onChanged),
    );
  if (Option.isSome(saved) && !hasVm) yield* writing.withPermit(write);

  const openVm = (operation: string) =>
    drive.ensure.pipe(
      Effect.andThen(runtime.loginVm(instanceId)),
      Effect.mapError((cause) => failure(operation, cause.message)),
    );

  /** What the login VM's disk says, whose answer has no secret in it. */
  const readSignedIn = Effect.fn("AcpVmSignIn.readSignedIn")(function* (handle: VmHandle) {
    const unreadable = failure("verify", "T3 Code could not read what OpenCode is signed in to.");
    const { exitCode, stdout } = yield* handle
      .exec({ command: OPENCODE_SIGNED_IN, cwd: "/tmp", env })
      .pipe(Effect.mapError(() => unreadable));
    if (exitCode !== 0) return yield* unreadable;
    const found = yield* decodeSignedIn(stdout).pipe(Effect.mapError(() => unreadable));
    return found.flatMap(({ id, name, connections }) => {
      // The first is the one that OpenCode uses.
      const used = connections.find(({ type }) => type === "credential");
      return used === undefined ? [] : [openCodeAccountOf(id, used.method) ?? { id, name }];
    });
  });

  /** How often a terminal opened or closed, so odd while one is open. */
  let terminals = 0;
  const readAndSave = Effect.fn("AcpVmSignIn.readAndSave")(function* (handle: VmHandle) {
    const then = terminals;
    const signedIn = yield* readSignedIn(handle);
    if (then % 2 === 0 && terminals === then) unread = false;
    const { freeModels } = options;
    const { models: before } = yield* SubscriptionRef.get(state);
    const listed = signedIn.length > 0 || freeModels;
    // Saved first, so that a failure to list models doesn't hide the sign-in.
    yield* save({ signedIn, models: listed ? before : [], freeModels, checked: true });
    if (!listed) return;
    const models = yield* options.models.pipe(
      Effect.mapError((cause) =>
        failure("refresh-models", `OpenCode could not list its models. ${cause.message}`),
      ),
    );
    yield* save({
      signedIn,
      models: withDefaultOf(before, models),
      freeModels,
      checked: true,
    });
  });
  const makeEnd = () => Deferred.makeUnsafe<never, ProviderSetupError>();
  let looksEnd = makeEnd();
  /**
   * Asks the login VM, which it starts. It belongs to the sign-ins there are as this is called: one that
   * still waits when they are deleted would make the VM anew, or save what is gone.
   */
  const look = (operation: string) => {
    const end = looksEnd;
    return Effect.suspend(() =>
      closed
        ? failure(operation, "This provider is being signed out or removed.")
        : openVm(operation).pipe(
            Effect.flatMap((handle) =>
              readAndSave(handle).pipe(
                Effect.timeoutOrElse({
                  duration: LOOK_TIMEOUT,
                  orElse: () => failure(operation, "OpenCode did not list its models in time."),
                }),
              ),
            ),
            // A sign-in that can't be read must still be one to sign out of.
            Effect.tapError(() =>
              unread
                ? SubscriptionRef.get(state).pipe(
                    Effect.flatMap((known) => save({ ...known, checked: false })),
                  )
                : Effect.void,
            ),
          ),
    ).pipe(
      (effect) => looking.withPermit(effect),
      (effect) => Effect.raceFirst(effect, Deferred.await(end)),
    );
  };
  const withoutLooks = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      closed = true;
      const end = looksEnd;
      looksEnd = makeEnd();
      return Deferred.fail(
        end,
        failure("refresh-models", "This provider was signed out or removed in the meantime."),
      ).pipe(Effect.andThen(effect));
    }).pipe(Effect.ensuring(Effect.sync(() => void (closed = removed))));
  yield* Effect.addFinalizer(() => {
    removed = true;
    return withoutLooks(Effect.void);
  });

  // By a user, so also when nothing is known: a server that ended during a sign-in never read it.
  const refreshModels = Effect.gen(function* () {
    if (!options.enabled) return;
    if (!options.freeModels && !(yield* runtime.hasLoginVm(instanceId))) return;
    yield* look("refresh-models");
  });

  /** Runs one fixed command in the login VM, with the user at its terminal. */
  const runTerminal = Effect.fn("AcpVmSignIn.runTerminal")(function* (
    handle: VmHandle,
    command: ReadonlyArray<string>,
    flowContext: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    const exited = yield* Deferred.make<number>();
    const output = yield* Queue.sliding<string>(64);
    const terminal = yield* Effect.acquireRelease(
      handle
        .openPty({ command, cols: 80, rows: 24, cwd: "/tmp", env })
        .pipe(
          Effect.mapError(() =>
            failure("start", "Could not open the sign-in terminal. Try again."),
          ),
        ),
      (opened) => endTerminal(opened, exited),
      { interruptible: true },
    );
    terminal.onData((data) => Queue.offerUnsafe(output, data.slice(-MAX_TRANSCRIPT)));
    terminal.onExit(({ exitCode }) => {
      Deferred.doneUnsafe(exited, Effect.succeed(exitCode));
    });
    let transcript = "";
    let outputOffset = 0;
    const update = () =>
      flowContext.setInteraction(
        { type: "terminal", id: "terminal", output: transcript, outputOffset },
        (response) =>
          Effect.sync(() => {
            if (response.type !== "terminal") return;
            if (response.size) terminal.resize(response.size.cols, response.size.rows);
            if (response.data) terminal.write(PtyAdapter.ptyInput(response.data, response.binary));
          }),
      );
    yield* update();
    yield* Queue.take(output).pipe(
      Effect.flatMap((data) => {
        outputOffset += data.length;
        transcript = (transcript + data).slice(-MAX_TRANSCRIPT);
        return update();
      }),
      Effect.forever,
      Effect.forkScoped,
    );
    return yield* Deferred.await(exited);
  }, Effect.scoped);

  const authenticate = Effect.fn("AcpVmSignIn.authenticate")(function* (
    methodId: string,
    flowContext: ProviderAuthFlow.ProviderAuthFlowContext,
  ) {
    if (!options.enabled) {
      return yield* failure("start", "Turn this provider on before signing in.");
    }
    const method = OPENCODE_SIGN_INS.find(({ id }) => id === methodId);
    if (method === undefined) return yield* failure("start", "OpenCode has no such sign-in here.");
    const handle = yield* openVm("start");
    yield* Effect.gen(function* () {
      unread = true;
      terminals += 1;
      const exitCode = yield* writing
        .withPermit(write)
        .pipe(
          Effect.andThen(runTerminal(handle, openCodeSignInCommand(method), flowContext)),
          Effect.ensuring(Effect.sync(() => void (terminals += 1))),
        );
      yield* flowContext.verifying;
      yield* handle
        .exec({ command: ["sync"], cwd: "/tmp" })
        .pipe(Effect.timeout("10 seconds"), Effect.ignore);
      const looked = yield* Effect.exit(look("verify"));
      if (Exit.isFailure(looked)) {
        yield* Effect.logWarning("Could not ask a provider for its models after a sign-in", {
          instanceId,
          errorTag: causeErrorTag(looked.cause),
        });
      }
      const isKey = method.method === "key";
      const notSaved = `OpenCode did not save the ${method.name}. Try again.`;
      if (exitCode !== 0) {
        return yield* failure(
          "start",
          isKey ? notSaved : `OpenCode did not finish signing in to ${method.name}. Try again.`,
        );
      }
      const { signedIn } = yield* SubscriptionRef.get(state);
      if (unread || !signedIn.some(({ id }) => id === method.id)) {
        yield* looked;
        return yield* failure(
          "verify",
          isKey ? notSaved : `OpenCode is not signed in to ${method.name}. Try again.`,
        );
      }
    }).pipe(
      // It can be saved by then, which the user has to be told of to remove it.
      Effect.onInterrupt(() => look("verify").pipe(Effect.ignore, Effect.forkIn(scope))),
    );
  });

  const logout = runtime.deleteLoginVm(instanceId, Effect.void).pipe(
    Effect.mapError(() =>
      failure("logout", "The VM with the sign-in could not be deleted. Try again."),
    ),
    Effect.andThen(
      Effect.suspend(() => {
        unread = false;
        return save({ ...SIGNED_OUT, freeModels: options.freeModels });
      }),
    ),
    withoutLooks,
    Effect.tap(() =>
      options.enabled && options.freeModels
        ? look("refresh-models").pipe(Effect.ignore({ log: true }), Effect.forkIn(scope))
        : Effect.void,
    ),
    Effect.as(
      "Signed out of everything on this provider. That deletes the sign-in from this computer, but doesn't end it at GitHub, OpenAI or whoever gave it to you: remove it in your account there.",
    ),
  );
  /** Removes the instance from the settings with `remove`, and what is kept here with it. */
  const removeWith = <A, E, R>(remove: Effect.Effect<A, E, R>) =>
    remove.pipe(
      Effect.tap(() => {
        removed = true;
        return writing.withPermit(Effect.ignore(fs.remove(file, { force: true }), { log: true }));
      }),
      withoutLooks,
    );

  const flow = yield* ProviderAuthFlow.make({
    instanceId,
    // Two instances have a login VM each, so they share nothing.
    credentialBinding: { owner: "t3", key: `acp-vm:${instanceId}` },
    methods: Effect.succeed(METHODS),
    signedIn: (yield* SubscriptionRef.get(state)).signedIn.length > 0,
    authenticate,
    logout,
    timeoutMs: Duration.toMillis(SIGN_IN_TIMEOUT),
  });

  let signingOut = false;
  let running: { readonly owner: string; readonly flowId: string } | undefined;
  /** By owner, its clients, and how often one came, went or started a sign-in. */
  const clients = new Map<string, { watching: number; moves: number }>();
  const move = (owner: string, by: -1 | 0 | 1) =>
    Effect.sync(() => {
      const { watching, moves } = clients.get(owner) ?? { watching: 0, moves: 0 };
      clients.set(owner, { watching: watching + by, moves: moves + 1 });
    });
  // Another move begins another wait, so that an old one doesn't end a new sign-in early.
  const endWithoutClient = (owner: string) =>
    Effect.suspend(() => {
      const then = clients.get(owner)?.moves;
      return Effect.suspend(() => {
        const now = clients.get(owner);
        if (running?.owner !== owner || now?.moves !== then || (now?.watching ?? 0) > 0) {
          return Effect.void;
        }
        return flow.cancel(owner, running.flowId).pipe(Effect.ignore);
      }).pipe(Effect.delay(CLIENT_GONE), Effect.forkIn(scope), Effect.asVoid);
    });

  const { withAccess: _withAccess, isChangingCredentials: _isChanging, ...controller } = flow;
  const auth: ProviderAuthController = {
    ...controller,
    // The threads of the instance go on: their agents read the sign-in as they start, one for each turn.
    isChangingCredentials: Effect.sync(() => signingOut),
    start: Effect.fnUntraced(function* (owner, _stopSessions, methodId) {
      const started = yield* flow.start(owner, Effect.void, methodId);
      if (started.flowId !== null) running = { owner, flowId: started.flowId };
      yield* move(owner, 0);
      yield* endWithoutClient(owner);
      return started;
    }),
    logout: (stopSessions) =>
      Effect.suspend(() => {
        signingOut = true;
        return flow.logout(Effect.andThen(options.endAgents, stopSessions));
      }).pipe(Effect.ensuring(Effect.sync(() => void (signingOut = false)))),
    subscribe: (owner) =>
      Effect.acquireRelease(move(owner, 1), () =>
        Effect.andThen(move(owner, -1), endWithoutClient(owner)),
      ).pipe(Effect.as(flow.subscribe(owner)), Stream.unwrap),
  };

  // Only when the setting was changed since the last look, so never just because the server starts.
  const {
    signedIn,
    models,
    freeModels: askedWithFree,
    checked,
  } = yield* SubscriptionRef.get(state);
  if (options.enabled && options.freeModels !== askedWithFree) {
    yield* save({
      signedIn,
      models: signedIn.length > 0 ? models : [],
      freeModels: options.freeModels,
      checked,
    });
    if (signedIn.length > 0 || options.freeModels) {
      yield* look("refresh-models").pipe(Effect.ignore({ log: true }), Effect.forkIn(scope));
    }
  }

  return {
    auth,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state).pipe(Stream.drop(1)),
    isDownloaded: drive.isMade,
    removeWith,
    refreshModels: () =>
      refreshModels.pipe(
        Effect.mapError(
          ({ detail }) =>
            new ProviderDriverError({
              driver: ProviderDriverKind.make("acpRegistry"),
              instanceId,
              detail,
            }),
        ),
      ),
  };
});
