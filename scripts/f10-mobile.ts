#!/usr/bin/env node
// Builds what a release publishes for the Android app, under its bucket keys, and uploads nothing: the
// APK, and the signed over-the-air update for installed apps with the same runtime version. The update
// names no track: Nightly gets it first, and Stable later gets a copy of the same `manifest`, one
// folder up. Both must be served as MANIFEST_CONTENT_TYPE.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect has no X.509 or RSA signatures.
import * as NodeCrypto from "node:crypto";

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { DOWNLOADS_URL, OTA_URL } from "@t3tools/shared/distribution";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { androidSdk } from "./mobile-native-client.ts";

const MANIFEST_BOUNDARY = "f10-update";
const MANIFEST_CONTENT_TYPE = `multipart/mixed; boundary=${MANIFEST_BOUNDARY}`;
const PACKAGE = "app.f10code.mobile";
const CODE_SIGNING_OID = "1.3.6.1.5.5.7.3.3";

class MobileReleaseError extends Schema.TaggedError<MobileReleaseError>()("MobileReleaseError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}
const fail = (detail: string) => new MobileReleaseError({ detail });

const ExportMetadata = Schema.fromJsonString(
  Schema.Struct({
    fileMetadata: Schema.Struct({
      android: Schema.Struct({
        bundle: Schema.String,
        assets: Schema.Array(Schema.Struct({ path: Schema.String, ext: Schema.String })),
      }),
    }),
  }),
);
const decodeExportMetadata = Schema.decodeEffect(ExportMetadata);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeEffect(JsonObject);
const encodeJsonObject = Schema.encodeEffect(JsonObject);

const paths = Effect.gen(function* () {
  const path = yield* Path.Path;
  const repo = yield* path.fromFileUrl(new URL("../", import.meta.url));
  return { repo, app: path.join(repo, "apps/mobile") };
});

/** The certificate apps embed: apps/mobile/certs/f10-ota.pem, or F10_MOBILE_OTA_CERTIFICATE_FILE. */
const otaCertificate = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { app } = yield* paths;
  const file = path.resolve(
    yield* Config.String("F10_MOBILE_OTA_CERTIFICATE_FILE").pipe(
      Config.withDefault(path.join(app, "certs/f10-ota.pem")),
    ),
  );
  if (!(yield* fs.exists(file))) {
    return yield* fail(`There is no update certificate at ${file}.`);
  }
  const pem = yield* fs.readFileString(file);
  const certificate = yield* Effect.try({
    try: () => new NodeCrypto.X509Certificate(pem),
    catch: (cause) => new MobileReleaseError({ detail: `${file} is not a certificate`, cause }),
  });
  // An app that embeds a certificate it won't accept can never be updated again.
  const now = yield* Clock.currentTimeMillis;
  if (
    !certificate.keyUsage?.includes(CODE_SIGNING_OID) ||
    !certificate.verify(certificate.publicKey) ||
    certificate.publicKey.asymmetricKeyType !== "rsa" ||
    now < certificate.validFromDate.getTime() ||
    now > certificate.validToDate.getTime()
  ) {
    return yield* fail(`${file} is not a valid self-signed RSA certificate for code signing.`);
  }
  return { file, certificate };
});

/** The environment Expo's config is read in, whatever the caller's own has set for a release. */
const expoEnvironment = Effect.fn("f10Mobile.expoEnvironment")(function* (
  overrides: Readonly<Record<string, string>>,
) {
  const {
    T3CODE_MOBILE_VERSION: _version,
    F10_MOBILE_UPDATE_URL: _updateUrl,
    F10_MOBILE_RUNTIME_VERSION: _runtimeVersion,
    F10_MOBILE_VERSION_CODE: _versionCode,
    ...inherited
  } = yield* HostProcess.Environment;
  return {
    ...inherited,
    APP_VARIANT: "production",
    MOBILE_VERSION_POLICY: "appVersion",
    NODE_ENV: "production",
    EXPO_NO_GIT_STATUS: "1",
    CI: "1",
    F10_MOBILE_OTA_CERTIFICATE_FILE: (yield* otaCertificate).file,
    ...overrides,
  };
});

const run = Effect.fn("f10Mobile.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly capture?: boolean;
  } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      stdin: "ignore",
      stdout: options.capture ? "pipe" : "inherit",
      stderr: "inherit",
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    }),
  );
  const [output, exitCode] = yield* Effect.all(
    [
      options.capture
        ? child.stdout.pipe(Stream.decodeText(), Stream.mkString)
        : Effect.succeed(""),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* fail(`${command} ${args[0] ?? ""} exited with ${exitCode}`);
  }
  return output;
}, Effect.scoped);

/**
 * Names what native code an app has: an update reaches only apps with its runtime version. The
 * release's version, its update URL and JavaScript don't count.
 */
const runtimeVersion = Effect.gen(function* () {
  const { app } = yield* paths;
  const output = yield* run(
    yield* HostProcess.ExecutablePath,
    [
      "--eval",
      // `extra` holds what JavaScript reads from the config; the others are not part of the app.
      `const f = require("expo/fingerprint");
       const s = f.SourceSkips;
       f.createFingerprintAsync(process.cwd(), {
         platforms: ["android"],
         silent: true,
         ignorePaths: ["android/**/*", "ios/**/*"],
         sourceSkips: f.DEFAULT_SOURCE_SKIPS | s.ExpoConfigVersions | s.ExpoConfigExtraSection |
           s.PackageJsonScriptsAll | s.GitIgnore | s.EasJson | s.Easignore,
       }).then(({ hash }) => console.log("\\nF10_RUNTIME_VERSION=" + hash));`,
    ],
    { cwd: app, env: yield* expoEnvironment({}), capture: true },
  );
  const hash = /^F10_RUNTIME_VERSION=([a-f0-9]{40})$/m.exec(output)?.[1];
  if (hash === undefined) return yield* fail("Expo did not return a fingerprint.");
  return hash;
});

const sha256 = (bytes: Uint8Array) => NodeCrypto.createHash("sha256").update(bytes);

const buildApk = Effect.fn("f10Mobile.buildApk")(function* (input: {
  readonly version: string;
  readonly out: string;
  readonly abi: "arm64-v8a" | "x86_64";
  readonly otaUrl: string;
  readonly downloadsUrl: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repo, app } = yield* paths;
  const keystore = path.resolve(yield* Config.String("F10_MOBILE_KEYSTORE_FILE"));
  const password = yield* Config.Redacted("F10_MOBILE_KEYSTORE_PASSWORD");
  if (!(yield* fs.exists(keystore))) return yield* fail(`There is no keystore at ${keystore}.`);
  const sdk = yield* androidSdk;
  if (sdk === undefined) return yield* fail("ANDROID_HOME names no Android SDK.");

  const runtime = yield* runtimeVersion;
  // Android installs only a higher one over an app, and a release's f10.N restarts when upstream's
  // version changes.
  const versionCode = Math.floor((yield* Clock.currentTimeMillis) / 60_000);
  yield* Console.log(`Building ${input.version} (${versionCode}) with runtime version ${runtime}`);
  const release = {
    T3CODE_MOBILE_VERSION: input.version,
    F10_MOBILE_VERSION_CODE: String(versionCode),
    F10_MOBILE_RUNTIME_VERSION: runtime,
    F10_MOBILE_UPDATE_URL: `${input.otaUrl}/android/updates/${runtime}/manifest`,
  };
  const env = { ...(yield* expoEnvironment(release)), ANDROID_HOME: sdk };

  const node = yield* HostProcess.ExecutablePath;
  yield* run(node, ["scripts/mobile-rtc-native.ts", input.abi], { cwd: repo });
  yield* run(
    path.join(app, "node_modules/.bin/expo"),
    ["prebuild", "--clean", "--platform", "android", "--no-install"],
    { cwd: app, env },
  );
  const android = path.join(app, "android");
  yield* run(
    path.join(android, "gradlew"),
    ["app:assembleRelease", `-PreactNativeArchitectures=${input.abi}`, "--no-daemon"],
    {
      cwd: android,
      env: {
        ...env,
        F10_MOBILE_KEYSTORE_FILE: keystore,
        F10_MOBILE_KEYSTORE_PASSWORD: Redacted.value(password),
      },
    },
  );
  const built = path.join(android, "app/build/outputs/apk/release/app-release.apk");

  const buildTools = path.join(sdk, "build-tools");
  const newest = (yield* fs.readDirectory(buildTools))
    .toSorted((a, b) => a.localeCompare(b, "en", { numeric: true }))
    .at(-1);
  if (newest === undefined) return yield* fail(`${buildTools} is empty.`);
  const signers = yield* run(
    path.join(buildTools, newest, "apksigner"),
    ["verify", "--print-certs", built],
    { capture: true },
  );
  if (signers.includes("CN=Android Debug")) {
    return yield* fail("The APK is signed with the debug key.");
  }
  const badging = yield* run(path.join(buildTools, newest, "aapt2"), ["dump", "badging", built], {
    capture: true,
  });
  const expected = `package: name='${PACKAGE}' versionCode='${versionCode}' versionName='${input.version}'`;
  if (!badging.startsWith(expected) || badging.includes("application-debuggable")) {
    return yield* fail(`The APK is not a release build of ${expected}.`);
  }

  const name = `F10-Code-${input.version}-${input.abi === "arm64-v8a" ? "arm64" : input.abi}.apk`;
  const key = `android/apk/v${input.version}/${name}`;
  const target = path.join(input.out, key);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.copyFile(built, target);
  const bytes = yield* fs.readFile(target);
  const latest = yield* encodeJsonObject({
    version: input.version,
    versionCode,
    runtimeVersion: runtime,
    url: `${input.downloadsUrl}/${key}`,
    sha256: sha256(bytes).digest("hex"),
    size: bytes.length,
  });
  yield* fs.writeFileString(path.join(input.out, "latest.json"), `${latest}\n`);
  yield* Console.log(`Wrote ${target} and latest.json: ${latest}\n${signers.trim()}`);
});

const buildUpdate = Effect.fn("f10Mobile.buildUpdate")(function* (input: {
  readonly version: string;
  readonly out: string;
  readonly otaUrl: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { app } = yield* paths;
  const { certificate } = yield* otaCertificate;
  const keyFile = path.resolve(yield* Config.String("F10_MOBILE_OTA_PRIVATE_KEY_FILE"));
  const keyPem = yield* fs.readFileString(keyFile);
  const privateKey = yield* Effect.try({
    try: () => NodeCrypto.createPrivateKey(keyPem),
    catch: (cause) => new MobileReleaseError({ detail: `${keyFile} is not a private key`, cause }),
  });
  if (!certificate.checkPrivateKey(privateKey)) {
    return yield* fail(`${keyFile} is not the key of the certificate the app embeds.`);
  }

  const runtime = yield* runtimeVersion;
  const env = yield* expoEnvironment({ T3CODE_MOBILE_VERSION: input.version });
  const expo = path.join(app, "node_modules/.bin/expo");
  const dist = yield* fs.makeTempDirectoryScoped({ prefix: "f10-mobile-update-" });
  yield* run(expo, ["export", "--platform", "android", "--output-dir", dist], { cwd: app, env });
  const { updates: _updates, ...expoClient } = yield* run(
    expo,
    ["config", "--type", "public", "--json"],
    { cwd: app, env, capture: true },
  ).pipe(Effect.flatMap(decodeJsonObject));

  const publishAsset = Effect.fn("f10Mobile.publishAsset")(function* (file: string) {
    const bytes = yield* fs.readFile(path.join(dist, file));
    const digest = sha256(bytes).digest();
    const key = `assets/${digest.toString("hex")}`;
    yield* fs.makeDirectory(path.join(input.out, "assets"), { recursive: true });
    yield* fs.writeFile(path.join(input.out, key), bytes);
    return {
      hash: digest.toString("base64url"),
      // The same as the APK's own copy has, so apps don't download that again.
      key: NodeCrypto.createHash("md5").update(bytes).digest("hex"),
      url: `${input.otaUrl}/${key}`,
    };
  });
  const { bundle, assets } = (yield* decodeExportMetadata(
    yield* fs.readFileString(path.join(dist, "metadata.json")),
  )).fileMetadata.android;
  const manifest = yield* encodeJsonObject({
    id: NodeCrypto.randomUUID(),
    // Apps order updates, and the one in their APK, by this time.
    createdAt: DateTime.formatIso(yield* DateTime.now),
    runtimeVersion: runtime,
    launchAsset: {
      ...(yield* publishAsset(bundle)),
      contentType: "application/javascript",
      fileExtension: ".bundle",
    },
    assets: yield* Effect.forEach(assets, (asset) =>
      publishAsset(asset.path).pipe(
        Effect.map((published) => ({
          ...published,
          contentType: "application/octet-stream",
          fileExtension: `.${asset.ext}`,
        })),
      ),
    ),
    metadata: {},
    extra: { expoClient },
  });
  const signature = NodeCrypto.sign("sha256", new TextEncoder().encode(manifest), privateKey);
  const target = path.join(input.out, `android/updates/${runtime}/nightly/manifest`);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.writeFileString(
    target,
    [
      `--${MANIFEST_BOUNDARY}`,
      'content-disposition: form-data; name="manifest"',
      "content-type: application/json; charset=utf-8",
      `expo-signature: sig="${signature.toString("base64")}", keyid="main", alg="rsa-v1_5-sha256"`,
      "",
      manifest,
      `--${MANIFEST_BOUNDARY}--`,
      "",
    ].join("\r\n"),
  );
  yield* Console.log(
    `Wrote ${target} (serve it as "${MANIFEST_CONTENT_TYPE}") and ${assets.length + 1} assets`,
  );
}, Effect.scoped);

const version = Flag.String("version").pipe(
  Flag.withSchema(Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/))),
  Flag.withDescription("The release's version, such as 0.1.17-f10.3."),
);
const out = Flag.String("out").pipe(Flag.withDescription("The directory to write to."));
const baseUrl = (name: string, url: string) =>
  Flag.String(name).pipe(
    Flag.withDescription(`Stands in for ${url} in a local test.`),
    Flag.optional,
    Flag.map(Option.getOrElse(() => url)),
  );
const otaUrl = baseUrl("ota-url", OTA_URL);

const command = Command.make("f10-mobile").pipe(
  Command.withDescription("Build the Android app's release files. Uploads nothing."),
  Command.withSubcommands([
    Command.make("runtime-version", {}, () =>
      runtimeVersion.pipe(Effect.flatMap((hash) => Console.log(hash))),
    ).pipe(Command.withDescription("Print this checkout's runtime version.")),
    Command.make(
      "build-apk",
      {
        version,
        out,
        abi: Flag.Literals("abi", ["arm64-v8a", "x86_64"]).pipe(
          Flag.withDescription("The APK's one ABI: arm64-v8a for a release, x86_64 for emulators."),
          Flag.withDefault("arm64-v8a"),
        ),
        otaUrl,
        downloadsUrl: baseUrl("downloads-url", DOWNLOADS_URL),
      },
      buildApk,
    ).pipe(
      Command.withDescription(
        "Write android/apk/v<version>/ and latest.json. Needs F10_MOBILE_KEYSTORE_FILE (alias f10code) and F10_MOBILE_KEYSTORE_PASSWORD.",
      ),
    ),
    Command.make("build-update", { version, out, otaUrl }, buildUpdate).pipe(
      Command.withDescription(
        "Write android/updates/<runtime version>/nightly/manifest and assets/. Needs F10_MOBILE_OTA_PRIVATE_KEY_FILE.",
      ),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
