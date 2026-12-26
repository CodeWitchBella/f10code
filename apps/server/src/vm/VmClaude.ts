/**
 * The Claude a VM thread runs: its provider instance's version on the host, as a host thread
 * would, when that release lists this server's Agent SDK as tested; otherwise the SDK's own pin.
 * A version's drive is made at the first boot that needs it, and ahead of time when an instance's
 * version changes (a provider update) on a server whose VM threads already run.
 */
import { ProviderDriverKind, type VmId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLAUDE_VERSION,
  claudeRelease,
  type GuestClaude,
  makeClaudeDrives,
} from "@t3tools/vm-firecracker/claude";
import { makeUserConfigDrives } from "@t3tools/vm-firecracker/claude-user-config";
import { VmClaudeSource, VmUserConfigSource } from "@t3tools/vm-firecracker/runtime";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type { HttpClient } from "effect/http";
import type { ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import { AGENT_SDK_VERSION, SDK_CLAUDE } from "./guestClaude.ts";
import { vmMembers } from "./VmMembers.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** How long a boot waits for its instance's first check since the server started. */
const FIRST_CHECK_WAIT = "10 seconds";

export class VmClaudeUnavailableError extends Schema.TaggedError<VmClaudeUnavailableError>()(
  "VmClaudeUnavailableError",
  { version: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `T3 Code could not get Claude Code ${this.version} for this VM. Check that this server can reach downloads.claude.ai, then try again.`;
  }
}

export class VmClaudeUntrustedError extends Schema.TaggedError<VmClaudeUntrustedError>()(
  "VmClaudeUntrustedError",
  {
    version: Schema.String,
    reason: Schema.Literals(["signature", "checksum"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const problem =
      this.reason === "signature"
        ? "isn't signed by Anthropic"
        : "doesn't match the checksum Anthropic signed for it";
    return `Claude Code ${this.version} from downloads.claude.ai ${problem}, so T3 Code won't run it in this VM. Try again later, or switch this Claude instance to another version.`;
  }
}

/** What the provider layers above the VMs tell them. */
export interface VmClaudeProviders {
  /** The Claude version that the provider instance of the VM's threads runs on the host, when known. */
  readonly versionFor: (vmId: VmId) => Effect.Effect<string | null>;
  /** Every Claude instance's host version, now and after each change, once all are known. */
  readonly versions: Stream.Stream<ReadonlyArray<string>>;
  /** The config folder of that instance, whose user parts the guest gets. */
  readonly userConfigDirFor: (vmId: VmId) => Effect.Effect<string | null>;
}

export class VmClaude extends Context.Service<
  VmClaude,
  {
    /** The drive a VM boots with; waits until `bind`. */
    readonly driveFor: (
      vmId: VmId,
    ) => Effect.Effect<string, VmClaudeUnavailableError | VmClaudeUntrustedError>;
    /** The user config drive a VM boots with, if any; waits until `bind`. */
    readonly userConfigFor: (vmId: VmId) => Effect.Effect<string | undefined>;
    readonly bind: (providers: VmClaudeProviders) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/vm/VmClaude") {}

type DriveServices =
  | FileSystem.FileSystem
  | Path.Path
  | HttpClient.HttpClient
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest;

export const make = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const context = yield* Effect.context<DriveServices>();
  const drives = yield* makeClaudeDrives({
    directory: path.join(baseDir, "vm", "claude"),
    searchPath: environment.PATH,
  });
  const userConfigDrives = yield* makeUserConfigDrives({
    directory: path.join(baseDir, "vm", "claude"),
    searchPath: environment.PATH,
  });
  const bound = yield* Deferred.make<VmClaudeProviders>();
  // Per host version: the release to run, or null when it wasn't tested with this SDK.
  const releases = new Map<string, GuestClaude | null>();

  const releaseFor = Effect.fnUntraced(function* (version: string) {
    const known = releases.get(version);
    if (known !== undefined) return known;
    const release = (yield* claudeRelease(version, AGENT_SDK_VERSION)) ?? null;
    releases.set(version, release);
    return release;
  });

  const driveForVersion = Effect.fn("VmClaude.driveForVersion")(function* (version: string | null) {
    if (version !== null && version !== SDK_CLAUDE.version && CLAUDE_VERSION.test(version)) {
      // A drive is only made for a release that passed the checks below; drives from before
      // signatures were checked have other names and aren't found.
      const made = yield* drives.find(version);
      if (made !== undefined) return made;
      const drive = yield* releaseFor(version).pipe(
        Effect.flatMap((release) => (release === null ? Effect.undefined : drives.ensure(release))),
        // A release or binary that isn't Anthropic's may be an attack, so it blocks the start
        // instead of falling back to the pin like a release that can't be reached.
        Effect.catch((cause) =>
          cause.step === "signature" || cause.step === "checksum"
            ? Effect.fail(new VmClaudeUntrustedError({ version, reason: cause.step, cause }))
            : Effect.logWarning(
                "Getting the host's Claude for VMs failed; using the SDK's",
                cause,
              ).pipe(Effect.as(undefined)),
        ),
      );
      if (drive !== undefined) return drive;
    }
    return yield* drives
      .ensure(SDK_CLAUDE)
      .pipe(
        Effect.mapError(
          (cause) => new VmClaudeUnavailableError({ version: SDK_CLAUDE.version, cause }),
        ),
      );
  }, Effect.provideContext(context));

  // Ahead of the next boot, only where VM threads already run: the first drive comes with the
  // first VM. Running VMs keep a removed version's drive open.
  const prepare = Effect.fn("VmClaude.prepare")(function* (versions: ReadonlyArray<string>) {
    if (!(yield* drives.used.pipe(Effect.provideContext(context)))) return;
    for (const version of versions) yield* driveForVersion(version).pipe(Effect.ignore);
    yield* drives
      .sweep(new Set([SDK_CLAUDE.version, ...versions]))
      .pipe(Effect.provideContext(context));
  });

  return VmClaude.of({
    driveFor: Effect.fn("VmClaude.driveFor")(function* (vmId: VmId) {
      const providers = yield* Deferred.await(bound);
      return yield* driveForVersion(yield* providers.versionFor(vmId));
    }),
    userConfigFor: Effect.fn("VmClaude.userConfigFor")(
      function* (vmId: VmId) {
        if (!(yield* settings.getSettings).vm.syncUserConfig) return undefined;
        const providers = yield* Deferred.await(bound);
        const configDir = yield* providers.userConfigDirFor(vmId);
        if (configDir === null) return undefined;
        return yield* userConfigDrives.ensure(configDir).pipe(Effect.provideContext(context));
      },
      // Unreadable settings, or a failed drive: the guest boots without the user's config.
      Effect.catch((cause) =>
        Effect.logWarning("Could not hand the user's Claude config to a VM", cause).pipe(
          Effect.as(undefined),
        ),
      ),
    ),
    bind: Effect.fn("VmClaude.bind")(function* (providers: VmClaudeProviders) {
      yield* Deferred.succeed(bound, providers);
      yield* providers.versions.pipe(
        Stream.changesWith((a, b) => a.join(" ") === b.join(" ")),
        Stream.runForEach(prepare),
        forkParked,
      );
    }),
  });
});

export const layer = Layer.effect(VmClaude, make);

/** Gives VMs their Claude drive; provide it to the VM runtime layer. */
export const layerSource = Layer.effect(
  VmClaudeSource,
  Effect.gen(function* () {
    return (yield* VmClaude).driveFor;
  }),
);

/** Gives VMs the user's Claude config drive; provide it to the VM runtime layer. */
export const layerUserConfigSource = Layer.effect(
  VmUserConfigSource,
  Effect.gen(function* () {
    return (yield* VmClaude).userConfigFor;
  }),
);

const awaitsFirstCheck = (instance: ProviderInstance) =>
  instance.snapshot.isAwaitingFirstCheck ?? Effect.succeed(false);

/**
 * An instance's version on the host. Right after the server starts, that takes the check every
 * instance then gets. It isn't asked for another, which would only start after that one.
 */
export const instanceVersion = Effect.fn("VmClaude.instanceVersion")(function* (
  instance: ProviderInstance,
  unchecked: Effect.Effect<string | null>,
) {
  yield* Stream.merge(Stream.succeed(null), instance.snapshot.streamChanges).pipe(
    Stream.mapEffect(() => awaitsFirstCheck(instance)),
    Stream.filter((awaits) => !awaits),
    Stream.runHead,
    // A hung check must not hold up a boot.
    Effect.timeoutOption(FIRST_CHECK_WAIT),
  );
  if (yield* awaitsFirstCheck(instance)) return yield* unchecked;
  return (yield* instance.snapshot.getSnapshot).version;
});

/** Binds the provider instance of a VM's threads and its host version, from the layers above the VMs. */
export const layerBind = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // Undefined while a version is missing: preparing sweeps every other version's drive.
    const claudeVersions = Effect.gen(function* () {
      const versions = new Set<string>();
      for (const instance of yield* instances.listInstances) {
        if (instance.driverKind !== CLAUDE_DRIVER || !instance.enabled) continue;
        if (yield* awaitsFirstCheck(instance)) return undefined;
        const { installed, version } = yield* instance.snapshot.getSnapshot;
        if (version !== null) versions.add(version);
        else if (installed) return undefined;
      }
      return [...versions].toSorted();
    });
    yield* (yield* VmClaude).bind({
      versionFor: Effect.fn("VmClaude.versionFor")(
        function* (vmId: VmId) {
          const [thread] = yield* vmMembers(vmId);
          if (thread === undefined) return null;
          const instance = yield* instances.getInstance(thread.providerInstanceId);
          if (instance?.driverKind !== CLAUDE_DRIVER) return null;
          return yield* instanceVersion(
            instance,
            // What the last server on this home found.
            Effect.map(
              providers.getProviders,
              (all) =>
                all.find((candidate) => candidate.instanceId === instance.instanceId)?.version ??
                null,
            ),
          );
        },
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.orElseSucceed(() => null),
      ),
      userConfigDirFor: Effect.fn("VmClaude.userConfigDirFor")(
        function* (vmId: VmId) {
          const [thread] = yield* vmMembers(vmId);
          if (thread === undefined) return null;
          const instance = yield* instances.getInstance(thread.providerInstanceId);
          return instance?.vmUserConfigDir ?? null;
        },
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.orElseSucceed(() => null),
      ),
      versions: Stream.concat(Stream.succeed(null), providers.streamChanges).pipe(
        Stream.mapEffect(() => claudeVersions),
        Stream.filter((versions) => versions !== undefined),
      ),
    });
  }),
);
