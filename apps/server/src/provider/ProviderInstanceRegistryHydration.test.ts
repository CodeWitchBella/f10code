import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  DEFAULT_SERVER_SETTINGS,
  SecretProviderKind,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { VM_DRIVERS } from "@t3tools/contracts/vm";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import type { AnyProviderDriver } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import { ServerSettingsService } from "../serverSettings.ts";
import { VM_REPLAY_INSTANCE_ID } from "../vm/vmReplay.ts";
import { withVmReplay } from "../../scripts/vm-replay/replay.ts";
import { BUILT_IN_DRIVERS } from "./builtInDrivers.ts";
import {
  deriveProviderInstanceConfigMap,
  layerSettingsWatcher,
  vmOnlyBlockedReason,
} from "./ProviderInstanceRegistryHydration.ts";
import { ProviderInstanceRegistryMutator } from "./ProviderInstanceRegistryMutator.ts";

const projectId = ProjectId.make("project-a");
const instanceId = ProviderInstanceId.make("codex_work");

function settingsWith(overrides: Partial<ServerSettings>): ServerSettings {
  return { ...DEFAULT_SERVER_SETTINGS, ...overrides };
}

describe("deriveProviderInstanceConfigMap", () => {
  it("turns a machine-disabled instance on when a project enables it", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: false },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: true } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toEqual({ driver: ProviderDriverKind.make("codex"), enabled: true });
  });

  it("ignores a project override that disables an instance, leaving the machine's config in charge", () => {
    const settings = settingsWith({
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    });

    const merged = deriveProviderInstanceConfigMap(settings);

    expect(merged[instanceId]).toBe(settings.providerInstances[instanceId]);
  });

  it("never runs a saved VM replay as Claude, and on a dev server only turns the fixed one off", () => {
    const claude = ProviderDriverKind.make("claudeAgent");
    const settings = settingsWith({
      providerInstances: {
        [VM_REPLAY_INSTANCE_ID]: {
          driver: claude,
          enabled: false,
          config: { binaryPath: "claude" },
        },
      },
    });
    const replay = { driver: claude, config: { binaryPath: "/nonexistent" } };

    expect(deriveProviderInstanceConfigMap(settings)[VM_REPLAY_INSTANCE_ID]).toBeUndefined();
    expect(deriveProviderInstanceConfigMap(settings, replay)[VM_REPLAY_INSTANCE_ID]).toEqual({
      ...replay,
      enabled: false,
    });
  });
});

describe("withVmReplay", () => {
  effectIt.effect("gives the replay instance nothing that reads the user's Claude account", () =>
    Effect.gen(function* () {
      const forbidden = () => Effect.die("read the user's Claude account");
      const claude = {
        driverKind: ProviderDriverKind.make("claudeAgent"),
        create: ({ instanceId, enabled }: { instanceId: string; enabled: boolean }) =>
          Effect.succeed({
            instanceId,
            enabled,
            snapshot: { getSnapshot: Effect.succeed({}) },
            orchestrationAdapter: {},
            vmApiCredential: forbidden,
            vmUserConfigDir: "/home/user/.claude",
            auth: {},
            consumeResetCredit: forbidden,
            addedByAnUpstreamMerge: forbidden,
          }),
      } as unknown as AnyProviderDriver<never>;

      const replay = yield* withVmReplay(claude).create({
        instanceId: VM_REPLAY_INSTANCE_ID,
        enabled: true,
      } as never);

      expect(Object.keys(replay).toSorted()).toEqual([
        "accentColor",
        "continuationIdentity",
        "displayName",
        "driverKind",
        "enabled",
        "instanceId",
        "orchestrationAdapter",
        "snapshot",
        "textGeneration",
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("vmOnlyBlockedReason", () => {
  it("leaves only what VMs run, and says why for every other driver", () => {
    const runnable = BUILT_IN_DRIVERS.filter(
      (driver) => vmOnlyBlockedReason(driver.driverKind) === undefined,
    ).map((driver) => driver.driverKind);

    expect(new Set(runnable)).toEqual(VM_DRIVERS);
    expect(vmOnlyBlockedReason(ProviderDriverKind.make("cursor"))).toMatch(
      /only Claude, Codex and OpenCode/,
    );
  });
});

describe("layerSettingsWatcher", () => {
  const provider = (label: string) => ({
    [SecretProviderId.make("personal")]: {
      kind: SecretProviderKind.make("one_password"),
      label,
      config: { account: "my" },
    },
  });

  const watch = (initial: ServerSettings | undefined) =>
    Effect.gen(function* () {
      const changes = yield* Queue.unbounded<ServerSettings>();
      const reconciled = yield* Queue.unbounded<void>();
      let reloads = 0;
      const mutator = Layer.succeed(ProviderInstanceRegistryMutator, {
        reconcile: () => Queue.offer(reconciled, undefined),
        reloadSecrets: () => Effect.sync(() => void reloads++),
        rebuild: () => Effect.void,
        applySecret: () => Effect.succeed([]),
      });
      yield* Layer.build(
        layerSettingsWatcher(Stream.fromQueue(changes), initial).pipe(Layer.provide(mutator)),
      );
      return {
        reloads: () => reloads,
        // Changes run one at a time, so the repeat's reconcile means the first one's reload decision is done.
        change: (settings: ServerSettings) =>
          Queue.offerAll(changes, [settings, settings]).pipe(
            Effect.andThen(Queue.take(reconciled)),
            Effect.andThen(Queue.take(reconciled)),
          ),
      };
    });

  effectIt.effect(
    "retries unreadable secrets when a secret provider changes, not when it is renamed",
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        const { reloads, change } = yield* watch(yield* settings.getSettings);

        yield* change(yield* settings.updateSettings({ secretProviders: provider("Personal") }));
        expect(reloads()).toBe(1);

        // A label is not read by any vault, so renaming a provider retries nothing.
        yield* change(yield* settings.updateSettings({ secretProviders: provider("Renamed") }));
        expect(reloads()).toBe(1);
      }).pipe(Effect.scoped, Effect.provide(ServerSettingsService.layerTest())),
  );
});
