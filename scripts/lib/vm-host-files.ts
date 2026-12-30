// The host files nix/flake.nix builds (VMs' and the auth gateway), named by a hash of the
// checkout's nix/ folder. scripts/f10-vm-host.ts builds and lists them; `vp run vm:image` records
// them for a dev server.
import {
  DEV_HOST_FILES_RECORD,
  ARM64_VM_HOST_FILE_NAMES,
  type HostFile,
  PUBLISHED_FILE_NAMES,
  type PublishedFileName,
  publishedVmHostFileName,
  VM_HOST_FILE_NAMES,
  vmHostFilesFor,
  VmHostFilesManifest,
  vmHostFileUrl,
  HostFilesManifest,
} from "@t3tools/host-files/manifest";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HostProcess from "@t3tools/shared/HostProcess";

export class VmHostFilesError extends Schema.TaggedError<VmHostFilesError>()("VmHostFilesError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export const repositoryRoot = Effect.flatMap(Effect.service(Path.Path), (path) =>
  path.fromFileUrl(new URL("../..", import.meta.url)),
);

const run = Effect.fn("vmHostFiles.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly inherit?: boolean } = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      stdin: "ignore",
      stderr: "inherit",
      ...(options.inherit ? { stdout: "inherit" } : {}),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    }),
  );
  const [output, exitCode] = yield* Effect.all(
    [
      options.inherit
        ? Effect.succeed("")
        : child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      child.exitCode,
    ],
    { concurrency: "unbounded" },
  );
  if (Number(exitCode) !== 0) {
    return yield* new VmHostFilesError({
      detail: `${command} ${args.join(" ")} exited with ${exitCode}`,
    });
  }
  return output;
}, Effect.scoped);

const sha256Hex = Effect.fnUntraced(function* (bytes: Uint8Array) {
  return yield* (yield* Digest.Digest).digestHex(Digest.sha256, bytes);
});

/**
 * Names a build of the host files: the sha256 of `sha256sum`'s lines for the files Git tracks in
 * nix/, as `git ls-files -z nix | xargs -0 sha256sum | sha256sum` prints it (f10-vm-host.yml).
 */
export const nixInputsHash = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  const names = (yield* run("git", ["ls-files", "-z", "nix"], { cwd: root }))
    .split("\0")
    .filter((name) => name !== "");
  const lines = yield* Effect.forEach(names, (name) =>
    fs.readFile(path.join(root, name)).pipe(
      Effect.flatMap(sha256Hex),
      Effect.map((hash) => `${hash}  ${name}\n`),
    ),
  );
  return yield* sha256Hex(new TextEncoder().encode(lines.join("")));
}).pipe(Effect.withSpan("vmHostFiles.nixInputsHash"));

const decodeManifest = Schema.decodeUnknownEffect(Schema.fromJsonString(HostFilesManifest));

export const readManifestFile = Effect.fn("vmHostFiles.readManifestFile")(function* (file: string) {
  const text = yield* (yield* FileSystem.FileSystem).readFileString(file);
  return yield* decodeManifest(text).pipe(
    Effect.mapError((cause) => new VmHostFilesError({ detail: `${file} is invalid: ${cause}` })),
  );
});

/** `f10-manifest.sh`'s exit code when CI hasn't published the files. */
const NOT_PUBLISHED = 3;

/**
 * The manifest CI published for the checkout's nix/, or undefined while there is none. Fails on
 * one that f10-vm-host.yml on main never attested.
 */
export const publishedManifest = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = path.join(yield* repositoryRoot, "scripts/f10-manifest.sh");
  const file = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "f10-manifest-" }),
    "manifest.json",
  );
  const child = yield* spawner.spawn(
    ChildProcess.make(script, ["fetch", file], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "inherit",
    }),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode === NOT_PUBLISHED) return undefined;
  if (exitCode !== 0) {
    return yield* new VmHostFilesError({
      detail:
        "The published host files could not be checked. This needs the GitHub CLI, signed in (`gh auth login`).",
    });
  }
  return yield* readManifestFile(file);
}).pipe(Effect.scoped, Effect.withSpan("vmHostFiles.publishedManifest"));

/** Whether `nix` is on PATH. */
export const hasNix = run("nix", ["--version"]).pipe(
  Effect.as(true),
  Effect.orElseSucceed(() => false),
);

/** Builds the flake output `name` with Nix and answers the file it makes. */
export const nixBuildFile = Effect.fn("vmHostFiles.nixBuildFile")(function* (name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  const built = (yield* run("nix", [
    "build",
    `path:${path.join(root, "nix")}#${name}`,
    "--no-link",
    "--print-out-paths",
    "--print-build-logs",
  ])).trim();
  return (yield* fs.stat(built)).type === "Directory" ? path.join(built, "bin", name) : built;
});

const KERNEL_CONFIG = "vmlinux-config";
const ARM64_BUILT_FILE_NAMES: ReadonlyArray<PublishedFileName> = [
  ...ARM64_VM_HOST_FILE_NAMES,
  `${KERNEL_CONFIG}-arm64`,
];
const isArm64File = (name: PublishedFileName) => ARM64_BUILT_FILE_NAMES.includes(name);
/** What an x86_64 host builds of the published files; an arm64 one builds the rest. */
const X64_BUILT_FILE_NAMES = PUBLISHED_FILE_NAMES.filter((name) => !isArm64File(name));

/** Writes `bytes` into `out` as `name`, and answers their sha256 and size. */
const writeHostFile = Effect.fnUntraced(function* (out: string, name: string, bytes: Uint8Array) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFile(path.join(out, name), bytes, { mode: 0o644 });
  return { sha256: yield* sha256Hex(bytes), size: bytes.length };
});

/**
 * Builds the VM files for this host's architecture with Nix into `out`, under their published
 * names, and answers their sha256s and sizes.
 */
export const buildVmHostFiles = Effect.fn("vmHostFiles.buildVm")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  const architecture = yield* HostProcess.Architecture;
  yield* fs.makeDirectory(out, { recursive: true });
  const files: Record<string, HostFile> = {};
  for (const name of VM_HOST_FILE_NAMES) {
    const published = publishedVmHostFileName(name, architecture);
    files[published] = yield* writeHostFile(
      out,
      published,
      yield* fs.readFile(yield* nixBuildFile(name)),
    );
  }
  return files;
});

/** The VM files an arm64 host builds for publishing, with their kernel's configuration. */
export const buildArm64HostFiles = Effect.fn("vmHostFiles.buildArm64")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* buildVmHostFiles(out);
  const config = yield* fs.readFile(yield* nixBuildFile(KERNEL_CONFIG));
  yield* writeHostFile(out, `${KERNEL_CONFIG}-arm64`, config);
});

/** The flake's checks of the files themselves, which build them. */
const FILE_CHECKS = [
  "f10-gateway",
  "f10-gateway-notices",
  "f10-vm-notices",
  "f10-rtc-native-android",
  "f10-rtc-native-notices",
] as const;
/** The flake's checks of their sources, which need none of the files. */
const SOURCE_CHECKS = ["f10-gateway-tests", "f10-rtc-native", "f10-rtc-native-audit"] as const;
const checkInstallables = (
  root: string,
  names: ReadonlyArray<(typeof FILE_CHECKS)[number] | (typeof SOURCE_CHECKS)[number]>,
) => names.map((name) => `git+file://${root}?dir=nix#checks.x86_64-linux.${name}`);

const nixBuildAll = (installables: ReadonlyArray<string>) =>
  run("nix", ["build", "--no-link", "--print-build-logs", ...installables], { inherit: true });

/**
 * Builds the published files x86_64 builds into `out` and runs the flake's checks of them. One
 * `nix build` makes them all, so that one link step doesn't leave the other cores idle.
 */
export const buildX64HostFiles = Effect.fn("vmHostFiles.buildX64")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  yield* nixBuildAll([
    ...X64_BUILT_FILE_NAMES.map((name) => `path:${path.join(root, "nix")}#${name}`),
    ...checkInstallables(root, FILE_CHECKS),
  ]);
  yield* fs.makeDirectory(out, { recursive: true });
  for (const name of X64_BUILT_FILE_NAMES) {
    yield* writeHostFile(out, name, yield* fs.readFile(yield* nixBuildFile(name)));
  }
});

/** Every published file in `out`: those {@link buildX64HostFiles} and {@link buildVmHostFiles} wrote. */
export const mergePublishedFiles = Effect.fn("vmHostFiles.mergePublished")(function* (
  out: string,
  from: { readonly x64: string; readonly arm64: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(out, { recursive: true });
  const files: Record<string, HostFile> = {};
  for (const name of PUBLISHED_FILE_NAMES) {
    const built = path.join(isArm64File(name) ? from.arm64 : from.x64, name);
    files[name] = yield* writeHostFile(out, name, yield* fs.readFile(built));
  }
  return files;
});

/** The GPL and LGPL files, which each get a SOURCE.txt beside them (f10-vm-host.yml's upload). */
const COPYLEFT_FILE_NAMES = ["vmlinux", "vmlinux-arm64", "bwrap", "bwrap-arm64"] as const;

/** What stands beside each copyleft file in the bucket: where its source is. */
export const sourceText = (files: Readonly<Record<string, HostFile>>) => {
  const link = (name: PublishedFileName, what: string) => {
    const sha256 = files[name]?.sha256 ?? "";
    return `${vmHostFileUrl(name, sha256)}\n  ${what}\n`;
  };
  return [
    "The source of the guest kernel (GPL-2.0) and bwrap (LGPL-2.1-or-later) F10 Code runs VMs with.\n",
    "This text is beside each of these files:\n",
    ...COPYLEFT_FILE_NAMES.map((name) => `  ${files[name]?.sha256}  ${name}\n`),
    "\n",
    link(
      "f10-vm-source",
      "Patches, configuration and build recipes, and bwrap's source (.tar.gz).",
    ),
    link("linux-source", "kernel.org's Linux that the patches apply to (.tar.xz)."),
    link("vmlinux-config", "The finished .config of the x86-64 kernel."),
    link("vmlinux-config-arm64", "The finished .config of the ARM64 kernel."),
    link("f10-vm-notices", "Licences and notices."),
  ].join("");
};

/** What `f10-vm-host.ts` builds with Nix on this architecture, as installables, for pre-filling the Nix cache. */
export const hostInstallables = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* repositoryRoot;
  const flake = `path:${path.join(root, "nix")}`;
  if ((yield* HostProcess.Architecture) === "arm64") {
    return [...VM_HOST_FILE_NAMES, KERNEL_CONFIG].map((name) => `${flake}#${name}`);
  }
  return [
    ...X64_BUILT_FILE_NAMES.map((name) => `${flake}#${name}`),
    ...checkInstallables(root, [...FILE_CHECKS, ...SOURCE_CHECKS]),
  ];
});

/** Runs the flake's checks that don't need the files {@link buildX64HostFiles} builds and checks. */
export const checkHostFileSources = Effect.gen(function* () {
  yield* nixBuildAll(checkInstallables(yield* repositoryRoot, SOURCE_CHECKS));
}).pipe(Effect.withSpan("vmHostFiles.checkSources"));

/**
 * Runs all the flake's checks: the gateway's tests, lints, licences, bans and release-binary checks,
 * and that the app's copies of its notices and the VM files' are current (outside nix/, hence the git+file flake);
 * the mobile RTC library's tests, lints, licences and bans, the workspace's Cargo.lock against the
 * flake's pinned RustSec database, and its Android build checks.
 */
export const checkHostFiles = Effect.gen(function* () {
  const root = yield* repositoryRoot;
  yield* nixBuildAll(checkInstallables(root, [...FILE_CHECKS, ...SOURCE_CHECKS]));
}).pipe(Effect.withSpan("vmHostFiles.check"));

/**
 * Runs the flake's `audit` app (cargo audit, with its ignore list) on `files`: against the pinned
 * RustSec database for a release, the current one for the weekly re-audit (`live`).
 */
export const auditHostFiles = Effect.fn("vmHostFiles.audit")(function* (
  files: ReadonlyArray<string>,
  options: { readonly live: boolean },
) {
  const path = yield* Path.Path;
  const flake = path.join(yield* repositoryRoot, "nix");
  const args = [...(options.live ? ["--live"] : []), ...files];
  yield* run("nix", ["run", `path:${flake}#audit`, "--", ...args], { inherit: true }).pipe(
    Effect.mapError(
      (cause) =>
        new VmHostFilesError({
          cause,
          detail:
            "The audit failed: bump the dependency, or ignore the advisory in nix/flake.nix with the reason",
        }),
    ),
  );
});

const encodeVmRecord = Schema.encodeEffect(
  Schema.fromJsonString(VmHostFilesManifest, { space: 2 }),
);

/**
 * This host's VM files: those CI published for the checkout's nix/, or else its own Nix build of
 * them into `out` (`built`). A dev server reads them from the record this writes.
 */
export const recordHostFiles = Effect.fn("vmHostFiles.record")(function* (out: string) {
  const fs = yield* FileSystem.FileSystem;
  const architecture = yield* HostProcess.Architecture;
  const nixHash = yield* nixInputsHash;
  const published = yield* publishedManifest;
  if (published === undefined) {
    yield* Effect.log(`No host files are published for nix/ ${nixHash}: building them with Nix`);
  }
  const all = published?.files ?? (yield* buildVmHostFiles(out));
  const files = vmHostFilesFor(all, architecture);
  if (files === undefined) {
    return yield* new VmHostFilesError({ detail: `nix/ ${nixHash} has no ${architecture} files` });
  }
  yield* fs.writeFileString(
    DEV_HOST_FILES_RECORD.pathname,
    `${yield* encodeVmRecord({ nixHash, files: all })}\n`,
  );
  return { nixHash, files, built: published === undefined };
});
