import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Electron from "electron";
import { beforeEach, vi } from "vite-plus/test";

import * as ElectronSafeStorage from "./ElectronSafeStorage.ts";

const safeStorage = {
  isEncryptionAvailable: vi.fn<Electron.SafeStorage["isEncryptionAvailable"]>(),
  encryptString: vi.fn<Electron.SafeStorage["encryptString"]>(),
  decryptString: vi.fn<Electron.SafeStorage["decryptString"]>(),
  encryptStringAsync: vi.fn<Electron.SafeStorage["encryptStringAsync"]>(),
  decryptStringAsync: vi.fn<Electron.SafeStorage["decryptStringAsync"]>(),
  getSelectedStorageBackend: vi.fn<Electron.SafeStorage["getSelectedStorageBackend"]>(),
};

const ciphertext = (format: string) => Buffer.from(`${format}ciphertext`, "latin1");

const withSafeStorage = <A, E>(
  host: { readonly platform: NodeJS.Platform; readonly flatpak: boolean },
  use: (storage: ElectronSafeStorage.ElectronSafeStorage["Service"]) => Effect.Effect<A, E>,
) =>
  ElectronSafeStorage.make(safeStorage).pipe(
    Effect.flatMap(use),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(HostProcess.Platform, host.platform),
        Layer.succeed(
          HostProcess.Environment,
          host.flatpak ? { FLATPAK_ID: "app.f10code.F10Code" } : {},
        ),
      ),
    ),
  );

const flatpak = { platform: "linux", flatpak: true } as const;
const linux = { platform: "linux", flatpak: false } as const;

describe("ElectronSafeStorage", () => {
  beforeEach(() => {
    for (const mock of Object.values(safeStorage)) mock.mockReset();
    safeStorage.getSelectedStorageBackend.mockReturnValue("gnome_libsecret");
  });

  it.effect("keeps only the Secret portal's v12 ciphertext in a Flatpak", () =>
    withSafeStorage(flatpak, (storage) =>
      Effect.gen(function* () {
        safeStorage.encryptStringAsync.mockResolvedValue(ciphertext("v12"));
        assert.deepEqual(yield* storage.encryptString("token"), ciphertext("v12"));

        // v10 is Chromium's hard-coded key: what basic_text and a missing portal give.
        for (const format of ["v10", "v11"]) {
          safeStorage.encryptStringAsync.mockResolvedValue(ciphertext(format));
          const error = yield* Effect.flip(storage.encryptString("token"));
          assert.equal(error._tag, "ElectronSafeStorageEncryptError");
          assert.include(String(error.cause), format);
        }
        assert.equal(safeStorage.encryptString.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("reads the keyring's secrets asynchronously outside a Flatpak, never writing v10", () =>
    withSafeStorage(linux, (storage) =>
      Effect.gen(function* () {
        safeStorage.encryptStringAsync.mockResolvedValue(ciphertext("v11"));
        assert.deepEqual(yield* storage.encryptString("token"), ciphertext("v11"));
        safeStorage.decryptStringAsync.mockResolvedValue({
          result: "token",
          shouldReEncrypt: false,
        });
        assert.equal(yield* storage.decryptString(ciphertext("v11")), "token");
        assert.equal(safeStorage.encryptString.mock.calls.length, 0);

        // The async API's silent fallback when the keyring is unreachable.
        safeStorage.encryptStringAsync.mockResolvedValue(ciphertext("v10"));
        const error = yield* Effect.flip(storage.encryptString("token"));
        assert.equal(error._tag, "ElectronSafeStorageEncryptError");
      }),
    ),
  );

  it.effect("keeps the sync API for KWallet, which has no async key provider", () =>
    withSafeStorage(linux, (storage) =>
      Effect.gen(function* () {
        safeStorage.getSelectedStorageBackend.mockReturnValue("kwallet6");
        safeStorage.encryptString.mockReturnValue(ciphertext("v11"));
        safeStorage.decryptString.mockReturnValue("token");
        assert.deepEqual(yield* storage.encryptString("token"), ciphertext("v11"));
        assert.equal(yield* storage.decryptString(ciphertext("v11")), "token");
        assert.equal(safeStorage.encryptStringAsync.mock.calls.length, 0);
        assert.equal(safeStorage.decryptStringAsync.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("gates on the keyring outside a Flatpak and tries the portal inside one", () =>
    Effect.gen(function* () {
      // basic_text: async still offers v10, which the sync check has always refused.
      safeStorage.isEncryptionAvailable.mockReturnValue(false);
      assert.isFalse(yield* withSafeStorage(linux, (storage) => storage.isEncryptionAvailable));
      assert.isTrue(yield* withSafeStorage(flatpak, (storage) => storage.isEncryptionAvailable));
    }),
  );

  it.effect("tells old data, a lost portal key and an unavailable portal apart in a Flatpak", () =>
    withSafeStorage(flatpak, (storage) =>
      Effect.gen(function* () {
        safeStorage.decryptStringAsync.mockRejectedValue(new Error("no key"));
        const legacy = yield* Effect.flip(storage.decryptString(ciphertext("v11")));
        assert.equal(legacy._tag, "ElectronSafeStorageUnreadableError");

        safeStorage.encryptStringAsync.mockResolvedValue(ciphertext("v10"));
        const unavailable = yield* Effect.flip(storage.decryptString(ciphertext("v12")));
        assert.equal(unavailable._tag, "ElectronSafeStorageUnavailableError");

        safeStorage.encryptStringAsync.mockResolvedValue(ciphertext("v12"));
        const lost = yield* Effect.flip(storage.decryptString(ciphertext("v12")));
        assert.equal(lost._tag, "ElectronSafeStorageDecryptError");

        // Read through the Secret Service while the Flatpak may still reach it.
        safeStorage.decryptStringAsync.mockResolvedValue({
          result: "token",
          shouldReEncrypt: true,
        });
        assert.equal(yield* storage.decryptString(ciphertext("v11")), "token");
      }),
    ),
  );

  it.effect("refuses a forged v10 blob in a Flatpak without decrypting it", () =>
    withSafeStorage(flatpak, (storage) =>
      Effect.gen(function* () {
        // v10 is Chromium's public hard-coded key, so a planted blob would otherwise decrypt.
        safeStorage.decryptStringAsync.mockResolvedValue({
          result: "forged",
          shouldReEncrypt: false,
        });
        const error = yield* Effect.flip(storage.decryptString(ciphertext("v10")));
        assert.equal(error._tag, "ElectronSafeStorageUnreadableError");
        assert.equal(safeStorage.decryptStringAsync.mock.calls.length, 0);
      }),
    ),
  );

  it.effect("keeps the sync API on macOS and Windows", () =>
    withSafeStorage({ platform: "darwin", flatpak: false }, (storage) =>
      Effect.gen(function* () {
        safeStorage.encryptString.mockReturnValue(ciphertext("v10"));
        safeStorage.decryptString.mockReturnValue("token");
        assert.deepEqual(yield* storage.encryptString("token"), ciphertext("v10"));
        assert.equal(yield* storage.decryptString(ciphertext("v10")), "token");
        assert.equal(safeStorage.encryptStringAsync.mock.calls.length, 0);
        assert.equal(safeStorage.decryptStringAsync.mock.calls.length, 0);
      }),
    ),
  );
});
