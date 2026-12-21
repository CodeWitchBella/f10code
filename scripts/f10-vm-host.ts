#!/usr/bin/env node
// Builds the host files (VMs' and the auth gateway) and the mobile RTC library for Android with
// nix/flake.nix and writes their manifest, which CI publishes at f10code.app/vm/host/<nixHash>/
// and release bundles carry. CI runs this from .github/workflows/f10-vm-host.yml.
// Runbook: docs/operations/06_f10-release.md.
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { HOST_FILE_NAMES, PUBLISHED_FILE_NAMES, vmHostFileUrl } from "@t3tools/host-files/manifest";
import * as Console from "effect/Console";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Command, Flag } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";

import {
  auditHostFiles,
  buildHostFiles,
  checkHostFiles,
  hostInstallables,
  nixInputsHash,
  publishedManifest,
  readManifestFile,
  repositoryRoot,
  VmHostFilesError,
} from "./lib/vm-host-files.ts";

/** Built with cargo-auditable, whose embedded dependency list the audit checks. */
const AUDITED = ["firecracker", "f10-vm-launch", "f10-gateway", "f10-gateway-arm64"] as const;
/** The mobile RTC library is static, which cargo-auditable doesn't reach: its lockfile is audited. */
const AUDITED_LOCKFILES = ["nix/f10-rtc-native/Cargo.lock"] as const;

const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const build = Effect.fn("vmHost.build")(function* (input: { readonly out: string }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const out = path.resolve(input.out);
  const nixHash = yield* nixInputsHash;
  const root = yield* repositoryRoot;
  const files = yield* buildHostFiles(out, PUBLISHED_FILE_NAMES);
  yield* checkHostFiles;
  yield* auditHostFiles(
    [
      ...AUDITED.map((name) => path.join(out, name)),
      ...AUDITED_LOCKFILES.map((file) => path.join(root, file)),
    ],
    { live: false },
  );
  const runUrl =
    env.GITHUB_RUN_ID && env.GITHUB_REPOSITORY
      ? `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined;
  const manifest = {
    nixHash,
    files,
    builtAt: DateTime.formatIso(yield* DateTime.now),
    ...(runUrl === undefined ? {} : { runUrl }),
  };
  yield* fs.writeFileString(
    path.join(out, "manifest.json"),
    `${yield* encodeManifest(manifest)}\n`,
  );
  yield* Console.log(`Built nix/ ${nixHash} into ${out}`);
});

/** The manifest at `file`, or else the one CI published for the checkout's nix/. */
const manifestFor = Effect.fn("vmHost.manifestFor")(function* (file: Option.Option<string>) {
  if (Option.isSome(file)) return yield* readManifestFile(file.value);
  const nixHash = yield* nixInputsHash;
  const published = yield* publishedManifest(nixHash);
  if (published === undefined) {
    return yield* new VmHostFilesError({
      detail: `No host files are published for nix/ ${nixHash} yet: f10-vm-host.yml publishes them when nix/ changes on main.`,
    });
  }
  return published;
});

const manifestFlag = Flag.String("manifest").pipe(
  Flag.withDescription("Read this manifest.json instead of the one published for nix/."),
  Flag.optional,
);

// The published binaries, so a new advisory fails the weekly run (`live`) too.
const auditPublished = Effect.fn("vmHost.auditPublished")(function* (input: {
  readonly live: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  const { files } = yield* manifestFor(Option.none());
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "f10-vm-host-" });
  const downloaded = yield* Effect.forEach(AUDITED, (name) =>
    Effect.gen(function* () {
      const file = path.join(work, name);
      const response = yield* client.get(vmHostFileUrl(name, files[name].sha256));
      yield* response.stream.pipe(Stream.run(fs.sink(file)));
      return file;
    }),
  );
  const root = yield* repositoryRoot;
  yield* auditHostFiles(
    [...downloaded, ...AUDITED_LOCKFILES.map((file) => path.join(root, file))],
    { live: input.live },
  );
  yield* checkHostFiles;
}, Effect.scoped);

const command = Command.make("f10-vm-host").pipe(
  Command.withDescription("Build and list the host files nix/flake.nix makes."),
  Command.withSubcommands([
    Command.make("hash", {}, () => nixInputsHash.pipe(Effect.flatMap(Console.log))).pipe(
      Command.withDescription("Print the hash of nix/, the folder under f10code.app/vm/host/."),
    ),
    Command.make(
      "build",
      {
        out: Flag.String("out").pipe(
          Flag.withDescription("Where to write the host files and manifest.json."),
        ),
      },
      build,
    ).pipe(
      Command.withDescription(
        "Build the host files with Nix, check and audit them, and write their manifest.",
      ),
    ),
    Command.make("list", { manifest: manifestFlag }, ({ manifest }) =>
      manifestFor(manifest).pipe(
        Effect.flatMap(({ files }) =>
          Effect.forEach(HOST_FILE_NAMES, (name) =>
            Console.log(`deps/${files[name].sha256}/${name}`),
          ),
        ),
      ),
    ).pipe(
      Command.withDescription(
        "Print the bucket key of each host file, one per line, for a release's artifacts.json.",
      ),
    ),
    Command.make("installables", {}, () =>
      hostInstallables.pipe(Effect.flatMap((all) => Console.log(all.join("\n")))),
    ).pipe(
      Command.withDescription(
        "Print what `build` builds with Nix, one installable per line, for scripts/f10-nix-cache-push.sh.",
      ),
    ),
    Command.make(
      "audit",
      {
        live: Flag.Boolean("live").pipe(
          Flag.withDescription("Fetch the current RustSec database instead of the pinned one."),
          Flag.withDefault(false),
        ),
      },
      auditPublished,
    ).pipe(
      Command.withDescription(
        "Audit the published Firecracker, launcher and gateways and the RTC workspace's Cargo.lock, and run the flake's checks.",
      ),
    ),
  ]),
);

Command.run(command, { version: "0.0.0" }).pipe(
  Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer, Digest.layerWebCrypto)),
  NodeRuntime.runMain,
);
