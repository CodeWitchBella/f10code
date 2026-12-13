// oxlint-disable-next-line effecttsgo/node-builtin-import -- The reference's default reads a dev checkout's record synchronously, before any service exists.
import * as NodeFS from "node:fs";

import { WEBSITE_URL } from "@t3tools/shared/distribution";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * The files `nix/flake.nix` builds for VMs: Firecracker, the rootless launcher, bwrap and the guest
 * kernel. CI builds them once per change to `nix/` (scripts/f10-vm-host.ts) and publishes each at
 * `deps/<sha256>/<name>`, with a manifest of their sha256s and sizes that release bundles carry.
 */
export const VM_HOST_FILE_NAMES = ["firecracker", "f10-vm-launch", "bwrap", "vmlinux"] as const;
export type VmHostFileName = (typeof VM_HOST_FILE_NAMES)[number];

const HostFile = Schema.Struct({ sha256: Schema.String, size: Schema.Number });
export const VmHostFiles = Schema.Struct({
  firecracker: HostFile,
  "f10-vm-launch": HostFile,
  bwrap: HostFile,
  vmlinux: HostFile,
});
export type VmHostFiles = typeof VmHostFiles.Type;

/** What a server reads from a published `manifest.json`; the rest is the build's record. */
export const VmHostFilesManifest = Schema.Struct({ nixHash: Schema.String, files: VmHostFiles });

/** Where CI publishes each build's manifest: `<nixHash>/manifest.json`. */
export const VM_HOST_FILES_BASE_URL = `${WEBSITE_URL}/vm/host`;

/** Where F10 Code downloads a host file: content-addressed, so f10code.app serves it immutably. */
export const vmHostFileUrl = (name: VmHostFileName, sha256: string) =>
  `${WEBSITE_URL}/deps/${sha256}/${name}`;

/**
 * A dev checkout's record of its host files, which `vp run vm:image` writes (gitignored). A
 * packaged server's bundle carries them instead.
 */
export const DEV_HOST_FILES_RECORD = new URL("../host-files.json", import.meta.url);

declare const __T3CODE_VM_HOST_FILES__: typeof VmHostFilesManifest.Encoded | null | undefined;

const bundled =
  typeof __T3CODE_VM_HOST_FILES__ !== "undefined" && __T3CODE_VM_HOST_FILES__ !== null
    ? __T3CODE_VM_HOST_FILES__.files
    : undefined;

/** Whether this server's bundle names its host files. */
export const VM_HOST_FILES_BUNDLED = bundled !== undefined;

export class VmHostFilesMissingError extends Schema.TaggedError<VmHostFilesMissingError>()(
  "VmHostFilesMissingError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "This server doesn't know which VM host files to use yet: `vp run vm:image` records them.";
  }
}

const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(VmHostFilesManifest));

// Read on each use, so a `vp run vm:image` after the server started counts.
const readDevRecord = Effect.try({
  try: () => NodeFS.readFileSync(DEV_HOST_FILES_RECORD, "utf8"),
  catch: (cause) => new VmHostFilesMissingError({ cause }),
}).pipe(
  Effect.flatMap((text) =>
    decodeRecord(text).pipe(Effect.mapError((cause) => new VmHostFilesMissingError({ cause }))),
  ),
  Effect.map((record) => record.files),
);

/** The host files this server uses: its bundle's, or a dev checkout's record. */
export const VmHostFilesSource = Context.Reference<
  Effect.Effect<VmHostFiles, VmHostFilesMissingError>
>("t3/vm/VmHostFilesSource", {
  defaultValue: () => (bundled === undefined ? readDevRecord : Effect.succeed(bundled)),
});

export const vmHostFiles = Effect.gen(function* () {
  return yield* yield* VmHostFilesSource;
});
