/**
 * The agents of the ACP Registry that VMs run: those with a `VmLoginRecipe`, each in the version that
 * T3 Code pins. It stands in for upstream's catalog, which installs the registry's own on the host.
 */
import {
  type AcpRegistryManagedBinaryUninstallInput,
  type AcpRegistrySearchAgent,
  type AcpRegistrySearchInput,
  officialAcpRegistryIconUrlForAgentId,
} from "@t3tools/contracts/acpRegistry";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { OPENCODE_VERSION } from "@t3tools/vm-firecracker/opencode";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../../config.ts";
import { HostThreads } from "../../hostThreads.ts";
import { VmLoginAgentUnavailableError, type VmLoginRecipe } from "../../vm/VmLoginAgents.ts";
import { OPENCODE_ENV, openCodeDrives, openCodeRecipe } from "./AcpVmOpenCode.ts";
import { OPENCODE_FREE_HOST, OPENCODE_SIGN_IN_HOSTS } from "./AcpVmOpenCodeSignIn.ts";

const OPENCODE = {
  id: "opencode",
  name: "OpenCode",
  version: OPENCODE_VERSION,
  description: "The open source coding agent. Works with GitHub Copilot, ChatGPT and API keys.",
  authors: ["Anomaly"],
  license: "MIT",
  website: "https://opencode.ai",
  repository: "https://github.com/anomalyco/opencode",
  icon: officialAcpRegistryIconUrlForAgentId("opencode"),
  distribution: "binary",
  integrity: "sha256",
} satisfies AcpRegistrySearchAgent;

/** Says so in place of starting one that has no recipe. */
export const NO_REGISTRY_AGENT =
  "T3 Code can't run this agent in a VM yet. Of the ACP Registry's agents, it runs OpenCode.";

export const isOpenCode = (settings: AcpRegistrySettings) =>
  settings.source === "registry" && settings.agentId === OPENCODE.id;

type DriveServices =
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest;

/** OpenCode's program for its login VMs. */
export class AcpVmOpenCodeDrive extends Context.Service<
  AcpVmOpenCodeDrive,
  {
    readonly isMade: Effect.Effect<boolean>;
    /** Downloads it first when it is missing. */
    readonly ensure: VmLoginRecipe["drive"];
  }
>()("t3/orchestration-v2/Adapters/AcpVmRegistry/AcpVmOpenCodeDrive") {}

const layerDrive = Layer.effect(
  AcpVmOpenCodeDrive,
  Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const { PATH } = yield* HostProcess.Environment;
    const context = yield* Effect.context<DriveServices>();
    const drives = yield* openCodeDrives({
      directory: path.join(baseDir, "vm", OPENCODE.id),
      searchPath: PATH,
    });
    return {
      isMade: drives.find.pipe(
        Effect.map((drive) => drive !== undefined),
        Effect.provideContext(context),
      ),
      ensure: drives.ensure.pipe(
        Effect.mapError(
          (cause) =>
            new VmLoginAgentUnavailableError({
              program: OPENCODE.name,
              version: OPENCODE_VERSION,
              step: cause.step,
              cause,
            }),
        ),
        Effect.tap(() => drives.sweep),
        Effect.provideContext(context),
        Effect.withSpan("AcpVmOpenCodeDrive.ensure"),
      ),
    };
  }),
);

const FAILED_STEPS: Readonly<Record<string, AcpRegistrySupport.AcpRegistryErrorReason>> = {
  checksum: "checksum_mismatch",
  download: "download_failed",
};

const refused = Effect.fail(
  new AcpRegistrySupport.AcpRegistryError({
    reason: "agent_not_found",
    detail: NO_REGISTRY_AGENT,
  }),
);

const refuse = () => refused;
const search = ({ query }: AcpRegistrySearchInput) => {
  const wanted = query.toLowerCase();
  const { id, name, description } = OPENCODE;
  const found = [id, name, description].some((text) => text.toLowerCase().includes(wanted));
  return Effect.succeed({ agents: found ? [OPENCODE] : [] });
};
// No host has one to find, start or remove. Drives go when their version does.
const notOnHost = () => Effect.succeed({ status: "unconfigured" as const });
const noIndex = () => Effect.succeed(false);
const noIndexToDrop = () => Effect.void;
const nothingToUninstall = ({ agentId }: AcpRegistryManagedBinaryUninstallInput) =>
  Effect.succeed({ agentId, removed: false });

const layerCatalog = Layer.effect(
  AcpRegistrySupport.AcpRegistryCatalog,
  Effect.gen(function* () {
    const drive = yield* AcpVmOpenCodeDrive;
    return {
      search,
      prepare: Effect.fn("AcpVmRegistry.prepare")(function* ({ agentId }) {
        if (agentId !== OPENCODE.id) return yield* refused;
        yield* drive.ensure.pipe(
          Effect.mapError(
            (cause) =>
              new AcpRegistrySupport.AcpRegistryError({
                reason: FAILED_STEPS[cause.step] ?? "install_failed",
                detail: cause.message,
                cause,
              }),
          ),
        );
        const { version, distribution } = OPENCODE;
        return { agentId, version, distribution, prepared: true as const };
      }),
      resolve: refuse,
      inspect: notOnHost,
      refreshIndex: noIndex,
      invalidateIndex: noIndexToDrop,
      uninstallManagedBinary: nothingToUninstall,
    };
  }),
);

type Upstream = typeof AcpRegistrySupport.layerFromHost;

/** In place of upstream's `layerFromHost`, which only host threads get. */
export const layer = Layer.unwrap(
  Effect.map(
    HostThreads,
    (
      hostThreads,
    ): Layer.Layer<Layer.Success<Upstream>, never, Layer.Services<Upstream> | AcpVmOpenCodeDrive> =>
      hostThreads
        ? AcpRegistrySupport.layerFromHost
        : Layer.merge(layerCatalog, AcpRegistryRuntimeCoordinator.layer),
  ),
).pipe(Layer.provideMerge(layerDrive));

/** What OpenCode needs to run for an instance with these settings. */
export const openCodeRecipeFor = (
  { freeModels }: AcpRegistrySettings,
  drive: VmLoginRecipe["drive"],
): VmLoginRecipe => ({
  ...openCodeRecipe,
  drive,
  hosts: freeModels ? [...OPENCODE_SIGN_IN_HOSTS, OPENCODE_FREE_HOST] : OPENCODE_SIGN_IN_HOSTS,
  ...(freeModels ? { env: OPENCODE_ENV } : {}),
});

/**
 * The settings that upstream's code gets for one. An instance's own command, arguments, distribution
 * and sign-in method are dropped, so that nothing but the recipe says what starts.
 */
export const openCodeSettings = (settings: AcpRegistrySettings): AcpRegistrySettings => ({
  ...settings,
  source: "local",
  agentId: "",
  commandPath: OPENCODE.id,
  commandArgs: [],
  authMethodId: "",
  distribution: "auto",
});

export const OPENCODE_ICON_URL = OPENCODE.icon;
