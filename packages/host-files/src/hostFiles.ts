// oxlint-disable-next-line effecttsgo/node-builtin-import -- The reference's default reads a dev checkout's record synchronously, before any service exists.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The dev gateway rule runs in standalone dev scripts too.
import * as NodePath from "node:path";

import {
  HOME_DIRECTORY_NAME,
  UPSTREAM_HOME_DIRECTORY_NAME,
  WEBSITE_URL,
} from "@t3tools/shared/distribution";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * The host files `nix/flake.nix` builds: for VMs, Firecracker, the rootless launcher, bwrap and
 * the guest kernel; for RTC, the f10-rtc-peer sidecar per architecture. CI builds them once per
 * change to `nix/` (scripts/f10-vm-host.ts) and publishes each at `deps/<sha256>/<name>`, with a
 * manifest of their sha256s and sizes that release bundles carry.
 */
export const VM_HOST_FILE_NAMES = ["firecracker", "f10-vm-launch", "bwrap", "vmlinux"] as const;
export type VmHostFileName = (typeof VM_HOST_FILE_NAMES)[number];
const RTC_PEER_FILE_NAMES = ["f10-rtc-peer", "f10-rtc-peer-arm64"] as const;
export type RtcPeerFileName = (typeof RTC_PEER_FILE_NAMES)[number];
export const HOST_FILE_NAMES = [...VM_HOST_FILE_NAMES, ...RTC_PEER_FILE_NAMES] as const;
export type HostFileName = (typeof HOST_FILE_NAMES)[number];
/**
 * The mobile app's native RTC library (nix/f10-rtc-native) per Android ABI, zstd-compressed, and
 * its notices. Published and pinned with the host files, but no server reads them: they are not
 * host files, so dev records and release bundles leave them out.
 */
export const RTC_NATIVE_FILE_NAMES = [
  "f10-rtc-native-arm64-v8a",
  "f10-rtc-native-x86_64",
  "f10-rtc-native-notices",
] as const;
export type RtcNativeFileName = (typeof RTC_NATIVE_FILE_NAMES)[number];
/** Everything CI builds and publishes for one build of `nix/`. */
export const PUBLISHED_FILE_NAMES = [...HOST_FILE_NAMES, ...RTC_NATIVE_FILE_NAMES] as const;
export type PublishedFileName = (typeof PUBLISHED_FILE_NAMES)[number];

const HostFile = Schema.Struct({ sha256: Schema.String, size: Schema.Number });
export const VmHostFiles = Schema.Struct({
  firecracker: HostFile,
  "f10-vm-launch": HostFile,
  bwrap: HostFile,
  vmlinux: HostFile,
});
export type VmHostFiles = typeof VmHostFiles.Type;
export const HostFiles = Schema.Struct({
  ...VmHostFiles.fields,
  "f10-rtc-peer": HostFile,
  "f10-rtc-peer-arm64": HostFile,
  "f10-rtc-native-arm64-v8a": Schema.optionalKey(HostFile),
  "f10-rtc-native-x86_64": Schema.optionalKey(HostFile),
  "f10-rtc-native-notices": Schema.optionalKey(HostFile),
});
export type HostFiles = typeof HostFiles.Type;

/**
 * What a server reads from a published `manifest.json`; the rest is the build's record. VMs read
 * only their files, so records and bundles from before the RTC files still decode.
 */
export const VmHostFilesManifest = Schema.Struct({ nixHash: Schema.String, files: VmHostFiles });
/** What CI publishes for each build of `nix/`, and `vp run vm:image` records. */
export const HostFilesManifest = Schema.Struct({ nixHash: Schema.String, files: HostFiles });

/** Where CI publishes each build's manifest: `<nixHash>/manifest.json`. */
export const VM_HOST_FILES_BASE_URL = `${WEBSITE_URL}/vm/host`;

/** Where F10 Code downloads a host file: content-addressed, so f10code.app serves it immutably. */
export const vmHostFileUrl = (name: PublishedFileName, sha256: string) =>
  `${WEBSITE_URL}/deps/${sha256}/${name}`;

/**
 * A dev checkout's record of its host files, which `vp run vm:image` writes (gitignored). A
 * packaged server's bundle carries them instead.
 */
export const DEV_HOST_FILES_RECORD = new URL("../host-files.json", import.meta.url);

declare const __T3CODE_VM_HOST_FILES__:
  | {
      readonly files: typeof VmHostFiles.Encoded &
        Partial<Record<RtcPeerFileName, typeof HostFile.Encoded>>;
    }
  | null
  | undefined;

const bundledFiles =
  typeof __T3CODE_VM_HOST_FILES__ !== "undefined" && __T3CODE_VM_HOST_FILES__ !== null
    ? __T3CODE_VM_HOST_FILES__.files
    : undefined;
const bundled: VmHostFiles | undefined = bundledFiles;

/**
 * The RTC sidecar this server's bundle pins, which it downloads to its T3 home at first use. A
 * bundle made before the manifest had RTC files pins none, and then has no sidecar.
 */
export const bundledRtcPeerFile = (name: RtcPeerFileName) => bundledFiles?.[name];

/**
 * A dev checkout's sidecar and its test peer, which `vp run rtc:peer` puts here (gitignored). Only
 * a server whose bundle names no host files (`HOST_FILES_BUNDLED`) looks here.
 */
export const DEV_RTC_PEER_DIRECTORY = new URL("../rtc-peer/", import.meta.url);
export const DEV_RTC_PEER = new URL("f10-rtc-peer", DEV_RTC_PEER_DIRECTORY);
export const DEV_RTC_TEST_PEER = new URL("f10-rtc-peer-testpeer", DEV_RTC_PEER_DIRECTORY);

/** The dev gateway (`run --dev` enabled) that `vp run gateway` links here (gitignored). */
export const DEV_GATEWAY_OUT_LINK = new URL("../gateway/result", import.meta.url);
export const DEV_GATEWAY = new URL("../gateway/result/bin/f10-gateway", import.meta.url);

/** `apps/server/scripts/dev.ts` writes this into its gateway's state; live installs never do. */
export const DEV_GATEWAY_MARKER = "started-by-dev-server";

const realPath = (path: string) => {
  try {
    return NodeFS.realpathSync(path);
  } catch {
    return NodePath.resolve(path);
  }
};

/**
 * The dev server's gateway state for its T3 `home`: `<home>/gateway`, except for the user's own
 * F10 or T3 home, where `gateway` is the live install's and the dev one uses `dev-gateway`. The
 * one rule for `vp run dev`, the dev `f10 pair --rtc` and the skill scripts.
 */
export const devGatewayStateDir = (home: string, userHome: string) => {
  const real = realPath(home);
  const live = [HOME_DIRECTORY_NAME, UPSTREAM_HOME_DIRECTORY_NAME].some(
    (name) => real === realPath(NodePath.join(userHome, name)),
  );
  return NodePath.join(real, live ? "dev-gateway" : "gateway");
};

/** Why tools must not touch `stateDir` as a dev gateway's, or undefined when a dev server owns it. */
export const devGatewayStateRefusal = (stateDir: string, userHome: string) => {
  const real = realPath(stateDir);
  for (const name of [HOME_DIRECTORY_NAME, UPSTREAM_HOME_DIRECTORY_NAME]) {
    if (real === realPath(NodePath.join(userHome, name, "gateway"))) {
      return `${real} is the installed F10's gateway state, never a dev server's.`;
    }
  }
  if (!NodeFS.existsSync(NodePath.join(real, DEV_GATEWAY_MARKER))) {
    return `No dev server started a gateway at ${real}: start \`vp run dev\` with the dev gateway first.`;
  }
  return undefined;
};

/** Marks `stateDir` as a dev server's gateway state before the gateway opens it (mode 0700). */
export const markDevGatewayState = (stateDir: string) => {
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(stateDir, DEV_GATEWAY_MARKER), "", { mode: 0o600 });
};

/** Whether this server's bundle names its host files: a packaged server's does. */
export const HOST_FILES_BUNDLED = bundled !== undefined;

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
