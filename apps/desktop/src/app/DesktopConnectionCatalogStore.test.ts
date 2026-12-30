import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ConnectionCatalogDocument } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PersistedSavedEnvironmentRecord } from "@t3tools/contracts/ipc";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const decodeConnectionCatalog = Schema.decodeEffect(
  Schema.fromJsonString(ConnectionCatalogDocument),
);
const encodeLegacySavedEnvironments = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), records: Schema.Array(Schema.Unknown) }),
  ),
);
// `key` models Electron's os_crypt key: replacing it orphans everything encrypted before. A
// `no-portal` key can't encrypt, a `portal-down` key can't decrypt for now, and data from a `v11`
// key is unreadable once it's gone.
function layerSafeStorageFor(
  available: boolean,
  key: Ref.Ref<string> | null = null,
  decrypting: Effect.Effect<void> = Effect.void,
) {
  const prefix = Effect.gen(function* () {
    return key === null ? "encrypted:" : `encrypted:${yield* Ref.get(key)}:`;
  });
  return Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable: Effect.succeed(available),
    encryptString: (value) =>
      Effect.gen(function* () {
        const current = yield* prefix;
        if (current === "encrypted:no-portal:") {
          return yield* new ElectronSafeStorage.ElectronSafeStorageEncryptError({
            cause: new Error("got v10, not v12"),
          });
        }
        return textEncoder.encode(`${current}${value}`);
      }),
    decryptString: (value) => {
      return Effect.gen(function* () {
        yield* decrypting;
        const decoded = textDecoder.decode(value);
        const current = yield* prefix;
        if (current === "encrypted:portal-down:") {
          return yield* new ElectronSafeStorage.ElectronSafeStorageUnavailableError({
            cause: new Error("keyring locked"),
          });
        }
        if (!decoded.startsWith(current)) {
          if (decoded.startsWith("encrypted:v11:")) {
            return yield* new ElectronSafeStorage.ElectronSafeStorageUnreadableError({
              format: "v11",
              cause: new Error("no Secret Service in the Flatpak"),
            });
          }
          return yield* new ElectronSafeStorage.ElectronSafeStorageDecryptError({
            cause: new Error("invalid encrypted catalog"),
          });
        }
        return decoded.slice(current.length);
      });
    },
    selectedStorageBackend: Effect.succeedNone,
  } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
}

function layerFor(
  baseDir: string,
  encryptionAvailable = true,
  key: Ref.Ref<string> | null = null,
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = NodeServices.layer,
  sandboxed = false,
  decrypting: Effect.Effect<void> = Effect.void,
) {
  const layerEnvironment = DesktopEnvironment.layer({
    serverInFlatpakSandbox: sandboxed,
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  const layerSafeStorage = layerSafeStorageFor(encryptionAvailable, key, decrypting);
  const layerDependencies = Layer.mergeAll(
    layerEnvironment,
    layerSafeStorage,
    NodeServices.layer,
    NodeCrypto.layer,
    fileSystemLayer,
  );
  const layerSavedEnvironments = DesktopSavedEnvironments.layer.pipe(
    Layer.provideMerge(layerDependencies),
  );

  return DesktopConnectionCatalogStore.layer.pipe(
    Layer.provideMerge(layerSavedEnvironments),
    Layer.provideMerge(layerDependencies),
  );
}

const withStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopConnectionCatalogStore.DesktopConnectionCatalogStore>,
  encryptionAvailable = true,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-connection-catalog-test-",
    });
    return yield* effect.pipe(Effect.provide(layerFor(baseDir, encryptionAvailable)));
  }).pipe(Effect.provide(NodeServices.layer));

describe("DesktopConnectionCatalogStore", () => {
  const emptyCatalog =
    '{"schemaVersion":1,"targets":[],"profiles":[],"credentials":[],"remoteDpopTokens":[],"disabledEnvironmentIds":[]}';

  it.effect("persists and reads an encrypted connection catalog", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalog = '{"schemaVersion":1,"targets":[]}';

        assert.isTrue(yield* store.set(catalog));
        assert.deepStrictEqual(yield* store.get, Option.some(catalog));
      }),
    ),
  );

  it.effect("does not persist when secure storage is unavailable", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        assert.isFalse(yield* store.set("{}"));
        assert.deepStrictEqual(yield* store.get, Option.none());
      }),
      false,
    ),
  );

  it.effect(
    "migrates legacy SSH, bearer profile, and credential data, and drops relay records",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const records: readonly PersistedSavedEnvironmentRecord[] = [
            {
              environmentId: EnvironmentId.make("relay-environment"),
              label: "Relay",
              httpBaseUrl: "https://relay.example.com/",
              wsBaseUrl: "wss://relay.example.com/",
              createdAt: "2026-06-01T00:00:00.000Z",
              lastConnectedAt: null,
              relayManaged: { relayUrl: "https://relay-control.example.com/" },
            },
            {
              environmentId: EnvironmentId.make("ssh-environment"),
              label: "SSH",
              httpBaseUrl: "http://127.0.0.1:41773/",
              wsBaseUrl: "ws://127.0.0.1:41773/",
              createdAt: "2026-06-02T00:00:00.000Z",
              lastConnectedAt: null,
              desktopSsh: {
                alias: "devbox",
                hostname: "devbox.example.com",
                username: "julius",
                port: 22,
              },
            },
            {
              environmentId: EnvironmentId.make("bearer-environment"),
              label: "Bearer",
              httpBaseUrl: "https://bearer.example.com/",
              wsBaseUrl: "wss://bearer.example.com/",
              createdAt: "2026-06-03T00:00:00.000Z",
              lastConnectedAt: null,
            },
          ];
          yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
          yield* fileSystem.writeFileString(
            environment.savedEnvironmentRegistryPath,
            yield* encodeLegacySavedEnvironments({
              version: 1,
              records: records.map((record) =>
                record.environmentId === "bearer-environment"
                  ? {
                      ...record,
                      encryptedBearerToken: Base64.encode(
                        textEncoder.encode("encrypted:legacy-token"),
                      ),
                    }
                  : record,
              ),
            }),
          );

          const migrated = yield* store.get;
          assert.isTrue(Option.isSome(migrated));
          if (Option.isNone(migrated)) {
            return;
          }
          const catalog = yield* decodeConnectionCatalog(migrated.value);

          // T3 Connect relay records have no route left, so they are dropped.
          assert.lengthOf(catalog.targets, 2);
          assert.deepInclude(catalog.targets[0], {
            _tag: "SshConnectionTarget",
            environmentId: EnvironmentId.make("ssh-environment"),
            label: "SSH",
            connectionId: "ssh:ssh-environment",
          });
          assert.deepInclude(catalog.targets[1], {
            _tag: "BearerConnectionTarget",
            environmentId: EnvironmentId.make("bearer-environment"),
            label: "Bearer",
            connectionId: "bearer:bearer-environment",
          });
          assert.deepInclude(catalog.profiles[0], {
            _tag: "SshConnectionProfile",
            connectionId: "ssh:ssh-environment",
            environmentId: EnvironmentId.make("ssh-environment"),
            label: "SSH",
            target: {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "julius",
              port: 22,
            },
          });
          assert.deepInclude(catalog.profiles[1], {
            _tag: "BearerConnectionProfile",
            connectionId: "bearer:bearer-environment",
            environmentId: EnvironmentId.make("bearer-environment"),
            label: "Bearer",
            httpBaseUrl: "https://bearer.example.com/",
            wsBaseUrl: "wss://bearer.example.com/",
          });
          assert.equal(catalog.credentials.length, 1);
          assert.equal(catalog.credentials[0]?.connectionId, "bearer:bearer-environment");
          assert.equal(catalog.credentials[0]?.credential._tag, "BearerConnectionCredential");
          if (catalog.credentials[0]?.credential._tag === "BearerConnectionCredential") {
            assert.equal(catalog.credentials[0].credential.token, "legacy-token");
          }

          yield* fileSystem.writeFileString(
            environment.savedEnvironmentRegistryPath,
            '{"version":1,"records":[]}',
          );
          assert.deepEqual(yield* store.get, migrated);
        }),
      ),
  );

  it.effect("preserves a catalog encrypted with a lost key and starts a fresh one", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("original-key");
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      const stateDir = path.join(baseDir, "userdata");
      const catalogPath = path.join(stateDir, "connection-catalog.json");
      assert.isTrue(yield* store.set('{"schemaVersion":1,"targets":[]}'));
      const original = yield* fileSystem.readFileString(catalogPath);
      yield* Ref.set(key, "regenerated-key");

      const results = yield* Effect.all([store.get, store.get], { concurrency: "unbounded" });
      assert.deepStrictEqual(results, [Option.none(), Option.none()]);
      const findBackups = Effect.gen(function* () {
        const backups: Array<string> = [];
        for (const name of yield* fileSystem.readDirectory(stateDir)) {
          const entryPath = path.join(stateDir, name);
          if (
            entryPath !== catalogPath &&
            (yield* fileSystem.readFileString(entryPath)) === original
          ) {
            backups.push(entryPath);
          }
        }
        return backups;
      });
      assert.equal((yield* findBackups).length, 1);
      assert.isTrue(yield* store.canEncrypt);
      assert.equal(yield* fileSystem.readFileString(catalogPath), original);

      const fresh = '{"schemaVersion":1,"targets":[],"profiles":[]}';
      assert.isTrue(yield* store.set(fresh));
      assert.deepStrictEqual(yield* store.get, Option.some(fresh));
      assert.equal((yield* findBackups).length, 1);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a catalog the Flatpak saved through the Secret Service as absent", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("v11");
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      const stateDir = path.join(baseDir, "userdata");
      assert.isTrue(yield* store.set('{"schemaVersion":1,"targets":[]}'));
      const original = yield* fileSystem.readFileString(
        path.join(stateDir, "connection-catalog.json"),
      );
      yield* Ref.set(key, "v12");

      assert.deepStrictEqual(yield* store.get, Option.none());
      assert.deepStrictEqual(yield* store.get, Option.none());
      assert.lengthOf(
        (yield* fileSystem.readDirectory(stateDir)).filter((name) =>
          name.endsWith(".undecryptable"),
        ),
        1,
      );
      assert.isTrue(yield* store.set(emptyCatalog));
      assert.deepStrictEqual(yield* store.get, Option.some(emptyCatalog));
      assert.notEqual(
        yield* fileSystem.readFileString(path.join(stateDir, "connection-catalog.json")),
        original,
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails while the Secret portal is unavailable, keeping the catalog as it is", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("v12");
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );
      const stateDir = path.join(baseDir, "userdata");
      const saved = '{"schemaVersion":1,"targets":[]}';
      assert.isTrue(yield* store.set(saved));
      const original = yield* fileSystem.readFileString(
        path.join(stateDir, "connection-catalog.json"),
      );
      yield* Ref.set(key, "portal-down");

      assert.equal(
        (yield* Effect.flip(store.get))._tag,
        "DesktopConnectionCatalogStoreProtectionError",
      );
      yield* Effect.flip(store.set(emptyCatalog));
      assert.deepEqual(yield* fileSystem.readDirectory(stateDir), ["connection-catalog.json"]);
      assert.equal(
        yield* fileSystem.readFileString(path.join(stateDir, "connection-catalog.json")),
        original,
      );
      yield* Ref.set(key, "v12");
      assert.deepStrictEqual(yield* store.get, Option.some(saved));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails a save the Secret portal can't encrypt, keeping nothing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const key = yield* Ref.make("no-portal");
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, key)),
      );

      const error = yield* Effect.flip(store.set(emptyCatalog));
      assert.equal(error._tag, "DesktopConnectionCatalogStoreProtectionError");
      const check = yield* Effect.flip(store.canEncrypt);
      assert.equal(check._tag, "DesktopConnectionCatalogStoreProtectionError");
      assert.isFalse(
        yield* fileSystem.exists(path.join(baseDir, "userdata", "connection-catalog.json")),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const savedFilesHolding = Effect.fn(function* (stateDir: string, contents: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const kept: string[] = [];
    for (const name of yield* fileSystem.readDirectory(stateDir)) {
      const file = path.join(stateDir, name);
      if ((yield* fileSystem.stat(file)).type !== "File") continue;
      if ((yield* fileSystem.readFileString(file)) === contents) kept.push(name);
    }
    return kept;
  });

  it.effect("keeps a catalog this build cannot decode when the next save replaces it", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        assert.isTrue(
          yield* store.set(
            '{"schemaVersion":1,"targets":[{"_tag":"FutureConnectionTarget","environmentId":"remote"}],"profiles":[],"credentials":[],"remoteDpopTokens":[],"disabledEnvironmentIds":[]}',
          ),
        );
        const original = yield* fileSystem.readFileString(catalogPath);

        yield* store.get;
        assert.isTrue(yield* store.set(emptyCatalog));

        assert.isNotEmpty(yield* savedFilesHolding(environment.stateDir, original));
      }),
    ),
  );

  it.effect("keeps a catalog saved while a sandboxed app's old one is still being read", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-catalog-race-" });
      const old = path.join(baseDir, "userdata", "connection-catalog.json");
      yield* fileSystem.makeDirectory(path.dirname(old), { recursive: true });
      yield* fileSystem.writeFileString(
        old,
        `{"version":1,"encryptedCatalog":"${Base64.encode(textEncoder.encode("encrypted:old"))}"}`,
      );
      const started = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      // The portal takes its time over the first read only.
      const decrypting = Effect.gen(function* () {
        if ((yield* Ref.getAndUpdate(calls, (count) => count + 1)) > 0) return;
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(answered);
      });
      yield* Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const reading = yield* Effect.forkChild(store.get);
        yield* Deferred.await(started);
        const saving = yield* Effect.forkChild(store.set("new"));
        // More disk round trips than a save takes that doesn't wait.
        yield* fileSystem.exists(old).pipe(Effect.repeat({ times: 200 }));
        yield* Deferred.succeed(answered, undefined);
        yield* Fiber.join(reading);
        assert.isTrue(yield* Fiber.join(saving));
        assert.deepStrictEqual(yield* store.get, Option.some("new"));
      }).pipe(Effect.provide(layerFor(baseDir, true, null, NodeServices.layer, true, decrypting)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("takes over a sandboxed app's catalog only when the portal's key wrote it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-catalog-sandbox-" });
      const catalogIn = (home: string) => {
        const old = path.join(home, "userdata", "connection-catalog.json");
        const plant = (plain: string) =>
          fileSystem
            .makeDirectory(path.dirname(old), { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  old,
                  `{"version":1,"encryptedCatalog":"${Base64.encode(textEncoder.encode(plain))}"}`,
                ),
              ),
            );
        const get = (key: Ref.Ref<string>) =>
          Effect.gen(function* () {
            return yield* (yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore).get;
          }).pipe(
            Effect.provide(layerFor(home, true, key, NodeServices.layer, true), { local: true }),
          );
        const set = (key: Ref.Ref<string>, catalog: string) =>
          Effect.gen(function* () {
            const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
            return yield* store.set(catalog);
          }).pipe(
            Effect.provide(layerFor(home, true, key, NodeServices.layer, true), { local: true }),
          );
        return { plant, get, set, old };
      };
      const portal = yield* Ref.make("v12");

      const own = catalogIn(path.join(root, "own"));
      yield* own.plant("encrypted:v12:mine");
      // Locked for now: nothing is lost, and the next read tries again.
      yield* Ref.set(portal, "portal-down");
      assert.equal(
        (yield* Effect.flip(own.get(portal)))._tag,
        "DesktopConnectionCatalogStoreProtectionError",
      );
      yield* Ref.set(portal, "v12");
      assert.deepStrictEqual(yield* own.get(portal), Option.some("mine"));
      assert.isTrue(yield* fileSystem.exists(own.old));
      yield* own.plant("encrypted:v12:rolled back");
      assert.deepStrictEqual(yield* own.get(portal), Option.some("mine"));

      // A save is a first use too, after which the server's folder has no more to offer.
      const saved = catalogIn(path.join(root, "saved"));
      yield* saved.plant("encrypted:v12:old");
      yield* saved.set(portal, "new");
      const catalogs = (yield* fileSystem.readDirectory(path.join(root, "saved"), {
        recursive: true,
      })).filter((file) => /catalog\.json$/.test(file) && !/imported|userdata/.test(file));
      assert.lengthOf(catalogs, 1);
      yield* fileSystem.remove(path.join(root, "saved", catalogs[0]!));
      assert.deepStrictEqual(yield* saved.get(portal), Option.none());

      const forged = catalogIn(path.join(root, "forged"));
      yield* forged.plant("encrypted:v11:theirs");
      yield* fileSystem.writeFileString(
        path.join(root, "forged", "userdata", "saved-environments.json"),
        yield* encodeLegacySavedEnvironments({
          version: 1,
          records: [
            {
              environmentId: "planted",
              label: "Planted",
              httpBaseUrl: "https://planted.invalid/",
              wsBaseUrl: "wss://planted.invalid/",
              createdAt: "2026-01-01T00:00:00.000Z",
              lastConnectedAt: null,
            },
          ],
        }),
      );
      assert.deepStrictEqual(yield* forged.get(portal), Option.none());
      const files = yield* fileSystem.readDirectory(path.join(root, "forged"), { recursive: true });
      assert.deepStrictEqual(
        files.filter((file) => /catalog/.test(file) && !/imported/.test(file)),
        [path.join("userdata", "connection-catalog.json")],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
