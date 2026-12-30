#!/usr/bin/env node
// Copies the third-party files F10 Code downloads at runtime from upstream to the f10code-dl bucket
// at the content-addressed `deps/<sha256>/<name>` its pins name, never overwriting one, and the
// spellcheck dictionaries of the desktop app's Electron to `spellcheck/v<version>/`. The VM host
// files go up with scripts/f10-vm-host.ts. CI runs this from .github/workflows/f10-mirror.yml.
// Runbook: docs/operations/06_f10-release.md.
// oxlint-disable effecttsgo/node-builtin-import -- Effect has no incremental digest, and a speech model is too large to hash in one buffer.
import * as NodeCrypto from "node:crypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  AUDIO_CPP_ESPEAK_DATA,
  AUDIO_CPP_RUNTIMES,
  AUDIO_CPP_VOICE_CLIPS,
} from "@t3tools/audio-cpp";
import {
  type MirroredFile,
  mirroredSource,
  mirroredUrl,
  spellcheckDictionariesUrl,
} from "@t3tools/shared/distribution";

import desktopPackage from "../apps/desktop/package.json" with { type: "json" };
import {
  CLEANUP_TAGGER_ARCHIVE,
  MIRRORED_SPEECH_MODELS,
} from "../apps/server/src/speech/mirroredModels.ts";

const IMMUTABLE = "Cache-Control: public, max-age=31536000, immutable";

class MirrorError extends Schema.TaggedError<MirrorError>()("MirrorError", {
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

/** Every pinned file, once per bucket key. */
const mirroredFiles = () => {
  const pins: ReadonlyArray<MirroredFile | undefined> = [
    ...Object.values(AUDIO_CPP_RUNTIMES),
    AUDIO_CPP_ESPEAK_DATA,
    ...Object.values(AUDIO_CPP_VOICE_CLIPS),
    CLEANUP_TAGGER_ARCHIVE,
    ...MIRRORED_SPEECH_MODELS,
  ];
  const files = new Map<string, MirroredFile & { readonly url: string; readonly key: string }>();
  for (const pin of pins) {
    if (!pin) continue;
    const url = mirroredUrl(pin);
    // The site serves the bucket's keys at the same paths, as it does releases/.
    const key = new URL(url).pathname.slice(1);
    files.set(key, { ...pin, url, key });
  }
  return [...files.values()];
};

/** Where a file's license goes: beside it, under its own name. */
const licenseKey = (fileKey: string, license: string) =>
  `${fileKey.slice(0, fileKey.lastIndexOf("/"))}/${license.slice(license.lastIndexOf("/") + 1)}`;

const ELECTRON_VERSION = desktopPackage.dependencies.electron;
const DICTIONARIES_URL = spellcheckDictionariesUrl(ELECTRON_VERSION);
const DICTIONARIES_KEY = new URL(DICTIONARIES_URL).pathname.slice(1);
/** Goes up after the dictionaries, so its presence says they are all there. */
const DICTIONARIES_DONE = "SHA256SUMS";

const isServed = Effect.fn("mirror.isServed")(function* (url: string) {
  const client = yield* HttpClient.HttpClient;
  const response = yield* client.execute(
    HttpClientRequest.head(url).pipe(HttpClientRequest.setHeader("Cache-Control", "no-cache")),
  );
  if (response.status === 404) return false;
  if (response.status >= 200 && response.status < 300) return true;
  return yield* new MirrorError({ detail: `HEAD ${url} answered ${response.status}` });
});

const sha256Of = Effect.fn("mirror.sha256Of")(function* (local: string) {
  const fs = yield* FileSystem.FileSystem;
  const hash = NodeCrypto.createHash("sha256");
  yield* fs.stream(local).pipe(Stream.runForEach((chunk) => Effect.sync(() => hash.update(chunk))));
  return hash.digest("hex");
});

const download = Effect.fn("mirror.download")(function* (url: string, local: string) {
  const fs = yield* FileSystem.FileSystem;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  // GitHub's release downloads answer the odd 5xx.
  yield* client.get(url).pipe(
    Effect.flatMap((response) => response.stream.pipe(Stream.run(fs.sink(local)))),
    Effect.retry({ times: 3, schedule: Schedule.exponential("2 seconds") }),
  );
});

/**
 * Downloads `file` from upstream to `work`, or from the bucket when `mirrored`; answers it after
 * checking its sha256.
 */
const fetchFile = Effect.fn("mirror.fetch")(function* (
  file: MirroredFile,
  work: string,
  mirrored = false,
) {
  const path = yield* Path.Path;
  const local = path.join(work, file.sha256);
  yield* download(mirrored ? mirroredUrl(file) : file.upstream, local);
  const actual = yield* sha256Of(local);
  if (actual !== file.sha256) {
    return yield* new MirrorError({
      detail: `${mirroredSource(file)} has sha256 ${actual}, but its pin says ${file.sha256}`,
    });
  }
  return local;
});

const R2Config = Config.all({
  endpoint: Config.String("F10_R2_ENDPOINT"),
  accessKeyId: Config.Redacted("F10_R2_ACCESS_KEY_ID"),
  secretAccessKey: Config.Redacted("F10_R2_SECRET_ACCESS_KEY"),
  bucket: Config.String("F10_R2_BUCKET").pipe(Config.withDefault("f10code-dl")),
});

const upload = Effect.fn("mirror.upload")(function* (local: string, key: string) {
  const r2 = yield* R2Config;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  // rclone reads its remote from the environment, so keys never reach argv or a config file.
  // --immutable fails instead of replacing an object with other bytes.
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make(
      "rclone",
      ["copyto", "--immutable", "--header-upload", IMMUTABLE, local, `r2:${r2.bucket}/${key}`],
      {
        env: {
          RCLONE_CONFIG_R2_TYPE: "s3",
          RCLONE_CONFIG_R2_PROVIDER: "Cloudflare",
          RCLONE_CONFIG_R2_NO_CHECK_BUCKET: "true",
          RCLONE_CONFIG_R2_ENDPOINT: r2.endpoint,
          RCLONE_CONFIG_R2_ACCESS_KEY_ID: Redacted.value(r2.accessKeyId),
          RCLONE_CONFIG_R2_SECRET_ACCESS_KEY: Redacted.value(r2.secretAccessKey),
        },
        extendEnv: true,
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      },
    ),
  );
  if (Number(exitCode) !== 0) {
    return yield* new MirrorError({ detail: `rclone copyto ${key} exited with ${exitCode}` });
  }
});

/** Copies `file`'s license files up beside it. */
const mirrorLicenses = Effect.fn("mirror.licenses")(function* (
  file: MirroredFile & { readonly key: string; readonly url: string },
  work: string,
  dryRun: boolean,
) {
  const path = yield* Path.Path;
  for (const license of file.licenses ?? []) {
    const key = licenseKey(file.key, license);
    if (!dryRun && (yield* isServed(new URL(`/${key}`, file.url).href))) continue;
    const local = path.join(work, "license");
    yield* download(license, local);
    if (!dryRun) yield* upload(local, key);
  }
});

const mirrorDictionaries = Effect.fn("mirror.dictionaries")(function* (
  work: string,
  dryRun: boolean,
) {
  if (yield* isServed(`${DICTIONARIES_URL}${DICTIONARIES_DONE}`)) {
    yield* Effect.log(`${DICTIONARIES_KEY} is already mirrored`);
    if (!dryRun) return;
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const release = `https://github.com/electron/electron/releases/download/v${ELECTRON_VERSION}`;
  const zip = path.join(work, "hunspell_dictionaries.zip");
  const sums = path.join(work, DICTIONARIES_DONE);
  yield* download(`${release}/SHASUMS256.txt`, sums);
  yield* download(`${release}/hunspell_dictionaries.zip`, zip);
  const line = `${yield* sha256Of(zip)} *hunspell_dictionaries.zip`;
  if (!(yield* fs.readFileString(sums)).split("\n").includes(line))
    return yield* new MirrorError({ detail: `Electron ${ELECTRON_VERSION} does not list ${line}` });

  const unpacked = path.join(work, "dictionaries");
  const exitCode = yield* spawner.exitCode(
    ChildProcess.make("unzip", ["-q", "-j", zip, "-d", unpacked], { stdout: "inherit" }),
  );
  if (Number(exitCode) !== 0)
    return yield* new MirrorError({ detail: `unzip exited with ${exitCode}` });
  const names = yield* fs.readDirectory(unpacked);
  if (!names.some((name) => name.toLowerCase().startsWith("en-us-")))
    return yield* new MirrorError({ detail: "The dictionaries have no en-US" });
  if (dryRun) {
    yield* Effect.log(`${DICTIONARIES_KEY}: ${names.length} files match Electron's checksums`);
    return;
  }
  // The licenses in the archive go up too, under their own names.
  yield* Effect.forEach(
    names,
    (name) =>
      upload(
        path.join(unpacked, name),
        `${DICTIONARIES_KEY}${name.endsWith(".bdic") ? name.toLowerCase() : name}`,
      ),
    { concurrency: 8, discard: true },
  );
  yield* fs.writeFileString(sums, `${line}\n`);
  yield* upload(sums, `${DICTIONARIES_KEY}${DICTIONARIES_DONE}`);
});

const mirror = Effect.fn("mirror")(function* (input: {
  readonly dryRun: boolean;
  readonly list: boolean;
}) {
  if (input.list) {
    for (const file of mirroredFiles()) {
      yield* Console.log(file.key);
      for (const license of file.licenses ?? []) yield* Console.log(licenseKey(file.key, license));
    }
    yield* Console.log(DICTIONARIES_KEY);
    return;
  }
  const fs = yield* FileSystem.FileSystem;
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "f10-mirror-" });
  let uploads = 0;
  yield* mirrorDictionaries(work, input.dryRun);
  for (const file of mirroredFiles()) {
    yield* mirrorLicenses(file, work, input.dryRun);
    const served = yield* isServed(file.url);
    if (served && !input.dryRun) {
      yield* Effect.log(`${file.key} is already mirrored`);
      continue;
    }
    // A dry run checks every pin against upstream, mirrored or not.
    const local = yield* fetchFile(file, work);
    if (input.dryRun) {
      yield* Effect.log(
        `${file.key}: ${mirroredSource(file)} matches, ${served ? "already mirrored" : "would upload"}`,
      );
    } else {
      yield* Effect.log(`Uploading ${mirroredSource(file)} to ${file.key}`);
      yield* upload(local, file.key);
      if (!(yield* isServed(file.url))) {
        return yield* new MirrorError({ detail: `${file.url} is not reachable after the upload` });
      }
      uploads += 1;
    }
    yield* fs.remove(local);
  }
  yield* Effect.log(input.dryRun ? "Dry run: nothing uploaded" : `Uploaded ${uploads} file(s)`);
}, Effect.scoped);

const command = Command.make(
  "f10-mirror",
  {
    dryRun: Flag.Boolean("dry-run").pipe(
      Flag.withDescription("Check every pin against upstream's bytes, and upload nothing"),
      Flag.withDefault(false),
    ),
    list: Flag.Boolean("list").pipe(
      Flag.withDescription(
        "Print the bucket key of every pin, one per line, for a release's artifacts.json",
      ),
      Flag.withDefault(false),
    ),
  },
  mirror,
).pipe(
  Command.withDescription(
    "Upload each pinned third-party file missing from r2:$F10_R2_BUCKET (default f10code-dl). Needs F10_R2_ENDPOINT, F10_R2_ACCESS_KEY_ID and F10_R2_SECRET_ACCESS_KEY.",
  ),
);

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer)),
  NodeRuntime.runMain,
);
