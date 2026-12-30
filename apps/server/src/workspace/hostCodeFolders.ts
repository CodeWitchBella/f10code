import { type AuthEnvironmentScope, AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { GitPreparePullRequestThreadInput, VcsCreateRefInput } from "@t3tools/contracts/git";
import { ProjectMutation } from "@t3tools/contracts/project";
import {
  RpcScopeAuthorization,
  ThreadWorkspaceDestination,
  WS_METHODS,
} from "@t3tools/contracts/rpc";
import { SourceControlCloneRepositoryInput } from "@t3tools/contracts/sourceControl";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { rpcAuthorizationError } from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import { makeRealLocation } from "../worktreesDirectory.ts";

/** A folder of workflow definition files, or one file, in place of the folder in the T3 home. */
export const workflowsOverride = Config.String("T3CODE_WORKFLOWS").pipe(Config.option);

export const workflowsFolderMessage = (target: string) =>
  `${target} holds the folder this server loads workflows from, or is inside it. Choose another folder.`;

const decodeClone = Schema.decodeUnknownSync(
  Schema.Struct({ destinationPath: SourceControlCloneRepositoryInput.fields.destinationPath }),
);
const decodeMutation = Schema.decodeUnknownSync(Schema.toType(ProjectMutation));
const decodeMove = Schema.decodeUnknownSync(Schema.Struct({ target: ThreadWorkspaceDestination }));
const decodeCreateRef = Schema.decodeUnknownSync(Schema.toType(VcsCreateRefInput));
const decodePrepare = Schema.decodeUnknownSync(Schema.toType(GitPreparePullRequestThreadInput));
const decodeCwd = Schema.decodeUnknownSync(Schema.Struct({ cwd: Schema.String }));

/**
 * Folders whose files run as programs on this computer: the workflows folder, whose definitions
 * the server loads, and the hidden folders of the home, which other programs start things from.
 */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { baseDir, workflowsDir, worktreesDir } = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const realLocation = yield* makeRealLocation;
  const workflows = path.resolve(
    Option.getOrElse(yield* workflowsOverride.pipe(Effect.orDie), () => workflowsDir),
  );

  // macOS folders usually ignore case, and `path.relative` already does on Windows.
  const fold = (target: string) => (platform === "darwin" ? target.toLowerCase() : target);
  const isInside = (target: string, folder: string) => {
    const relative = path.relative(fold(folder), fold(target));
    return relative.split(path.sep)[0] !== ".." && !path.isAbsolute(relative);
  };

  /** Whether files put in `target` could land in the workflows folder. */
  const holdsWorkflows = Effect.fn("hostCodeFolders.holdsWorkflows")(function* (target: string) {
    const folder = yield* realLocation(path.resolve(target));
    // The folder may be a link: both what it points at and the link itself count.
    const link = path.join(yield* realLocation(path.dirname(workflows)), path.basename(workflows));
    return [yield* realLocation(workflows), link].some(
      (place) => isInside(folder, place) || isInside(place, folder),
    );
  });

  const isHiddenInHome = Effect.fn("hostCodeFolders.isHiddenInHome")(function* (target: string) {
    const written = path.resolve(target);
    const real = yield* realLocation(written);
    // The server's own folders can be below a hidden one.
    for (const own of [worktreesDir, ServerConfig.newProjectsFolder(baseDir, path)]) {
      if (isInside(real, yield* realLocation(own))) return false;
    }
    const home = yield* HostProcess.HomeDirectory;
    const homes = [path.resolve(home), yield* realLocation(home)];
    return [written, real].some((place) =>
      homes.some(
        (folder) =>
          isInside(place, folder) &&
          path
            .relative(fold(folder), fold(place))
            .split(path.sep)
            .some((segment) => segment.startsWith(".")),
      ),
    );
  });

  const written = (target: string) =>
    Effect.map(HostProcess.HomeDirectory, (home) =>
      path.resolve(expandHomePath(target.trim(), home)),
    );

  /** A clone destination only a caller that manages providers may choose. */
  const restrictedDestination = Effect.fn("hostCodeFolders.restrictedDestination")(function* (
    target: string,
  ) {
    const folder = yield* written(target);
    return (yield* holdsWorkflows(folder)) || (yield* isHiddenInHome(folder));
  });

  /** A project folder only a caller that manages providers may choose, as one versioning its workflows does. */
  const restrictedProject = Effect.fn("hostCodeFolders.restrictedProject")(function* (
    target: string,
  ) {
    return yield* holdsWorkflows(yield* written(target));
  });

  /** Whether the checkout `cwd` is in could change workflows. */
  const restrictedCheckout = Effect.fn("hostCodeFolders.restrictedCheckout")(function* (
    cwd: string,
  ) {
    const folder = yield* realLocation(path.resolve(cwd));
    let root = folder;
    while (
      !(yield* fileSystem.exists(path.join(root, ".git")).pipe(Effect.orElseSucceed(() => false)))
    ) {
      const parent = path.dirname(root);
      if (parent === root) return yield* holdsWorkflows(folder);
      root = parent;
    }
    return yield* holdsWorkflows(root);
  });

  /** Whether this call names a folder that takes `providers:manage` besides the method's own scope. */
  const needsProvidersManage = Effect.fn("hostCodeFolders.needsProvidersManage")(function* (
    method: string,
    payload: unknown,
  ) {
    switch (method) {
      case WS_METHODS.sourceControlCloneRepository:
      case WS_METHODS.projectCloneStart:
        return yield* restrictedDestination(decodeClone(payload).destinationPath);
      case WS_METHODS.projectsMutate: {
        const mutation = decodeMutation(payload);
        return (
          mutation.type !== "project.delete" &&
          mutation.workspaceRoot !== undefined &&
          (yield* restrictedProject(mutation.workspaceRoot))
        );
      }
      case WS_METHODS.threadsMoveWorkspace: {
        const { target } = decodeMove(payload);
        return "path" in target && (yield* restrictedProject(target.path));
      }
      case WS_METHODS.vcsCreateRef:
        return (
          decodeCreateRef(payload).switchRef === true &&
          (yield* restrictedCheckout(decodeCwd(payload).cwd))
        );
      case WS_METHODS.gitPreparePullRequestThread:
        return (
          decodePrepare(payload).mode === "local" &&
          (yield* restrictedCheckout(decodeCwd(payload).cwd))
        );
      case WS_METHODS.vcsInit:
      case WS_METHODS.vcsPull:
      case WS_METHODS.vcsSwitchRef:
      case WS_METHODS.sourceControlPublishRepository:
        return yield* restrictedCheckout(decodeCwd(payload).cwd);
      default:
        return false;
    }
  });

  return { holdsWorkflows, restrictedDestination, restrictedProject, needsProvidersManage };
});

/**
 * Adds the folder check to the RPC scope check, for a session without `providers:manage`. It runs
 * after the method's own scopes and before the handler.
 */
export const withProvidersManageCheck =
  (
    hostCode: Pick<Effect.Success<typeof make>, "needsProvidersManage">,
    scopes: ReadonlyArray<AuthEnvironmentScope>,
  ) =>
  <A, E, R>(authorization: Layer.Layer<A | RpcScopeAuthorization, E, R>) =>
    scopes.includes(AuthProvidersManageScope)
      ? authorization
      : Layer.effect(
          RpcScopeAuthorization,
          Effect.map(
            RpcScopeAuthorization,
            (authorize) => (effect, call) =>
              authorize(
                Effect.flatMap(
                  hostCode.needsProvidersManage(call.rpc._tag, call.payload),
                  (needed) =>
                    needed ? Effect.fail(rpcAuthorizationError(AuthProvidersManageScope)) : effect,
                ),
                call,
              ),
          ),
        ).pipe(Layer.provideMerge(authorization));
