/**
 * The Claude a VM thread runs: its provider instance's version on the host when that release lists
 * this server's Agent SDK as tested, otherwise the SDK's own pin. Its drive is made at the first
 * boot that needs it, or when a provider update changes the version on a server that runs VMs. A VM
 * of Codex's threads gets Codex's drive in its place, always this server's own pin.
 */
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { VmId } from "@t3tools/contracts/vm";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CLAUDE_VERSION,
  claudeRelease,
  type GuestClaude,
  makeClaudeDrives,
} from "@t3tools/vm-firecracker/claude";
import { GUEST_CODEX, makeCodexDrives } from "@t3tools/vm-firecracker/codex";
import { makeUserConfigDrives } from "@t3tools/vm-firecracker/claude-user-config";
import {
  loginVmInstance,
  VmClaudeSource,
  VmUserConfigSource,
} from "@t3tools/vm-firecracker/runtime";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as HttpClient from "effect/http/HttpClient";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { forkParked } from "../serverActivation.ts";
import { AGENT_SDK_VERSION, SDK_CLAUDE } from "./guestClaude.ts";
import { type VmLoginAgentUnavailableError, VmLoginRecipes } from "./VmLoginAgents.ts";
import { vmMembers } from "./VmMembers.ts";

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const ACP_DRIVER = ProviderDriverKind.make("acpRegistry");

/** How long a boot waits for its instance's first check since the server started. */
const FIRST_CHECK_WAIT = "10 seconds";
/** The same when the last server on this home saved a version, which is rarely another. */
const FIRST_CHECK_WAIT_SAVED = "2 seconds";

/** Long enough for a boot to open the drive it was handed. */
const BOOT_OPENS_DRIVE = Duration.minutes(10);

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

export class VmCodexUnavailableError extends Schema.TaggedError<VmCodexUnavailableError>()(
  "VmCodexUnavailableError",
  { version: Schema.String, step: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    switch (this.step) {
      case "checksum":
        return `Codex ${this.version} from github.com doesn't match the checksum T3 Code has for it, so T3 Code won't run it in this VM. Try again later.`;
      case "download":
        return `T3 Code could not get Codex ${this.version} for this VM. Check that this server can reach github.com, then try again.`;
      default:
        return `T3 Code could not prepare Codex ${this.version} for this VM. Check that the disk of the T3 Code host has space left, then try again.`;
    }
  }
}

/** Any guess would boot the VM without its agent, and over a sleeping one's memory. */
export class VmAgentUnknownError extends Schema.TaggedError<VmAgentUnknownError>()(
  "VmAgentUnknownError",
  { vmId: VmId },
) {
  override get message(): string {
    return "T3 Code could not tell which provider this thread uses, so it did not start the thread's VM. Nothing in the VM was changed. Check that the thread's provider is still in Settings, then try again.";
  }
}

export interface VmClaudeVersions {
  readonly versions: ReadonlyArray<string>;
  /** Whether that is every instance's. If not, a drive that none of them needs may still be needed. */
  readonly complete: boolean;
}

/** What the provider layers above the VMs tell them. */
export interface VmClaudeProviders {
  /** Whose agent the VM's threads run. Null refuses the VM's start. */
  readonly driverFor: (vmId: VmId) => Effect.Effect<ProviderDriverKind | null>;
  /** The Claude version that the provider instance of the VM's threads runs on the host, when known. */
  readonly versionFor: (vmId: VmId) => Effect.Effect<string | null>;
  /** The Claude instances' known host versions, now and after each change. */
  readonly versions: Stream.Stream<VmClaudeVersions>;
  /** The config folder of that instance, whose user parts the guest gets. */
  readonly userConfigDirFor: (vmId: VmId) => Effect.Effect<string | null>;
}

export class VmClaude extends Context.Service<
  VmClaude,
  {
    /** The drive a VM boots with, if its agent has one; waits until `bind`. */
    readonly driveFor: (
      vmId: VmId,
    ) => Effect.Effect<
      string | undefined,
      | VmClaudeUnavailableError
      | VmClaudeUntrustedError
      | VmCodexUnavailableError
      | VmAgentUnknownError
      | VmLoginAgentUnavailableError
    >;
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
  const codexDrives = yield* makeCodexDrives({
    directory: path.join(baseDir, "vm", "codex"),
    searchPath: environment.PATH,
  });
  const userConfigDrives = yield* makeUserConfigDrives({
    directory: path.join(baseDir, "vm", "claude"),
    searchPath: environment.PATH,
  });
  const bound = yield* Deferred.make<VmClaudeProviders>();
  // When a boot last asked for a version. It opens the drive only once the VM starts.
  const booting = new Map<string, number>();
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

  const codexDrive = codexDrives.ensure(GUEST_CODEX).pipe(
    Effect.mapError(
      (cause) =>
        new VmCodexUnavailableError({
          version: GUEST_CODEX.version,
          step: cause.step,
          cause,
        }),
    ),
    // Earlier servers' pins.
    Effect.tap(() => codexDrives.sweep(new Set([GUEST_CODEX.version]))),
    Effect.provideContext(context),
    Effect.withSpan("VmClaude.codexDrive"),
  );

  const loginRecipes = yield* VmLoginRecipes;

  const markBooting = (version: string) =>
    Effect.map(Clock.currentTimeMillis, (now) => void booting.set(version, now));

  // Ahead of the next boot, only where VM threads already run: the first drive comes with the
  // first VM. Running VMs keep a removed version's drive open.
  const prepare = Effect.fn("VmClaude.prepare")(function* ({
    versions,
    complete,
  }: VmClaudeVersions) {
    if (!(yield* drives.used.pipe(Effect.provideContext(context)))) return;
    for (const version of versions) yield* driveForVersion(version).pipe(Effect.ignore);
    if (!complete) return;
    const wanted = new Set([SDK_CLAUDE.version, ...versions]);
    const openedBefore = (yield* Clock.currentTimeMillis) - Duration.toMillis(BOOT_OPENS_DRIVE);
    yield* drives
      .sweep({
        has: (version) => wanted.has(version) || (booting.get(version) ?? 0) > openedBefore,
      })
      .pipe(Effect.provideContext(context));
  });

  return VmClaude.of({
    driveFor: Effect.fn("VmClaude.driveFor")(function* (vmId: VmId) {
      const loginOf = loginVmInstance(vmId);
      if (loginOf !== undefined) {
        const recipe = loginRecipes.get(loginOf);
        // One whose instance is being made again has none for a moment.
        if (recipe === undefined) return yield* new VmAgentUnknownError({ vmId });
        return yield* recipe.drive;
      }
      const providers = yield* Deferred.await(bound);
      const driver = yield* providers.driverFor(vmId);
      if (driver === null) return yield* new VmAgentUnknownError({ vmId });
      if (driver === CODEX_DRIVER) return yield* codexDrive;
      // Its agent is a program that the guest already has.
      if (driver === ACP_DRIVER) return undefined;
      const version = yield* providers.versionFor(vmId);
      if (version === null) return yield* driveForVersion(null);
      // Again once it is there, since making it can take minutes.
      yield* markBooting(version);
      return yield* driveForVersion(version).pipe(Effect.tap(() => markBooting(version)));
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
        Stream.changesWith(
          (a, b) => a.complete === b.complete && a.versions.join(" ") === b.versions.join(" "),
        ),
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
  savedVersion: Effect.Effect<string | null>,
) {
  const saved = yield* savedVersion;
  yield* Stream.merge(Stream.succeed(null), instance.snapshot.streamChanges).pipe(
    Stream.mapEffect(() => awaitsFirstCheck(instance)),
    Stream.filter((awaits) => !awaits),
    Stream.runHead,
    // A hung check must not hold up a boot.
    Effect.timeoutOption(saved === null ? FIRST_CHECK_WAIT : FIRST_CHECK_WAIT_SAVED),
  );
  if (yield* awaitsFirstCheck(instance)) return saved;
  return (yield* instance.snapshot.getSnapshot).version;
});

/** Binds the provider instance of a VM's threads and its host version, from the layers above the VMs. */
export const layerBind = Layer.effectDiscard(
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    const claudeVersions = Effect.gen(function* () {
      const versions = new Set<string>();
      let complete = true;
      for (const instance of yield* instances.listInstances) {
        if (instance.driverKind !== CLAUDE_DRIVER || !instance.enabled) continue;
        if (yield* awaitsFirstCheck(instance)) {
          complete = false;
          continue;
        }
        const { installed, version } = yield* instance.snapshot.getSnapshot;
        if (version !== null) versions.add(version);
        else if (installed) complete = false;
      }
      return { versions: [...versions].toSorted(), complete };
    });
    const threadOf = Effect.fnUntraced(
      function* (vmId: VmId) {
        const [thread] = yield* vmMembers(vmId);
        // The one it is named for keeps its record once it is deleted.
        return thread ?? (yield* projections.findThread(ThreadId.make(vmId)));
      },
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );
    const instanceFor = Effect.fnUntraced(
      function* (vmId: VmId) {
        const thread = yield* threadOf(vmId);
        return thread === null
          ? undefined
          : yield* instances.getInstance(thread.providerInstanceId);
      },
      Effect.orElseSucceed(() => undefined),
    );
    // An instance is not live while its secrets are read, its settings are broken or it was removed.
    const driverFor = Effect.fn("VmClaude.driverFor")(
      function* (vmId: VmId) {
        const thread = yield* threadOf(vmId);
        if (thread === null) return null;
        const instanceId = thread.providerInstanceId;
        const live = yield* instances.getInstance(instanceId);
        if (live !== undefined) return live.driverKind;
        const saved = yield* settings.getSettings.pipe(
          Effect.map((all) => deriveProviderInstanceConfigMap(all)[instanceId]?.driver),
          Effect.orElseSucceed(() => undefined),
        );
        if (saved !== undefined) return saved;
        const { providerThreads } = yield* projections.getThreadProviderContext(
          thread.id,
          instanceId,
        );
        return (
          providerThreads.find((candidate) => candidate.providerInstanceId === instanceId)
            ?.driver ?? null
        );
      },
      Effect.catch((cause) =>
        Effect.logWarning("Could not read which provider a VM's thread uses", cause).pipe(
          Effect.as(null),
        ),
      ),
    );
    yield* (yield* VmClaude).bind({
      driverFor,
      versionFor: Effect.fn("VmClaude.versionFor")(function* (vmId: VmId) {
        const instance = yield* instanceFor(vmId);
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
      }),
      userConfigDirFor: (vmId) =>
        Effect.map(instanceFor(vmId), (instance) => instance?.vmUserConfigDir ?? null),
      versions: Stream.concat(Stream.succeed(null), providers.streamChanges).pipe(
        Stream.mapEffect(() => claudeVersions),
      ),
    });
  }),
);
