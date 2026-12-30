/**
 * Guest agent drives: one read-only squashfs per agent build in `<T3 home>/vm/agents`, holding
 * `t3-vm-agent` (mounted at /opt/t3). The server ships the agent, so it never differs from the
 * one the server speaks to, and a new build needs no image rebuild. Drives are named by the
 * binary's hash and never change; a VM opens its drive at boot.
 */
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { GUEST_RUST_TARGET } from "./guestArchitecture.ts";
import { runImageCommand, type GuestImageOutput } from "./guestImage.ts";

/** The binary, gzipped and base64-encoded; null when the bundle was built without it. */
declare const __T3CODE_VM_GUEST_AGENT__: string | null | undefined;

/** Where `cargo build --release --target <GUEST_RUST_TARGET>` in native/vm-agent puts it. */
export const GUEST_AGENT_BUILD_PATH = `native/vm-agent/target/${GUEST_RUST_TARGET}/release/t3-vm-agent`;
const DRIVE_SUFFIX = ".sqfs";
const quiet = () => Effect.void;

export class VmGuestAgentError extends Schema.TaggedError<VmGuestAgentError>()(
  "VmGuestAgentError",
  {
    step: Schema.Literals(["missing", "squash", "store"]),
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.step === "missing"
      ? `The VM guest agent isn't built (${this.detail}). \`vp run vm:image\` builds it.`
      : `Making the VM guest agent's drive failed at ${this.step}.`;
  }
}

/**
 * Compiles the guest agent with cargo into `GUEST_AGENT_BUILD_PATH` (a no-op when current), for
 * `vp run vm:image`. Needs the `GUEST_RUST_TARGET` Rust target.
 */
export const buildGuestAgent = Effect.fn("guestAgentDrive.build")(function* (
  repoRoot: string,
  output: GuestImageOutput,
) {
  const path = yield* Path.Path;
  yield* runImageCommand(output, "cargo", [
    "build",
    "--release",
    "--locked",
    "--target",
    GUEST_RUST_TARGET,
    "--manifest-path",
    path.join(repoRoot, "native/vm-agent/Cargo.toml"),
  ]);
});

const gunzipBase64 = (content: string) =>
  Effect.promise(async () => {
    const compressed = new Uint8Array(Result.getOrThrow(Base64.decode(content)));
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  });

/** The cargo build a checkout's server reads the agent from. */
const checkoutGuestAgentPath = Effect.gen(function* () {
  const path = yield* Path.Path;
  return path.join(
    yield* path.fromFileUrl(new URL("../../..", import.meta.url)),
    GUEST_AGENT_BUILD_PATH,
  );
});

/** Why no VM can boot for want of the agent (the missing cargo build's path in a checkout). */
export const missingGuestAgent: Effect.Effect<
  { readonly detail?: string } | undefined,
  never,
  FileSystem.FileSystem | Path.Path
> = Effect.gen(function* () {
  if (typeof __T3CODE_VM_GUEST_AGENT__ !== "undefined") {
    return __T3CODE_VM_GUEST_AGENT__ === null ? {} : undefined;
  }
  const fs = yield* FileSystem.FileSystem;
  const binary = yield* checkoutGuestAgentPath;
  const present = yield* fs.exists(binary).pipe(Effect.orElseSucceed(() => false));
  return present ? undefined : { detail: binary };
}).pipe(Effect.orElseSucceed(() => undefined));

/** The agent binary: inlined in a server bundle, read from the cargo build in a checkout. */
const guestAgentBinary = Effect.gen(function* () {
  if (typeof __T3CODE_VM_GUEST_AGENT__ !== "undefined") {
    if (__T3CODE_VM_GUEST_AGENT__ === null) {
      return yield* new VmGuestAgentError({ step: "missing", detail: "not in this build" });
    }
    return yield* gunzipBase64(__T3CODE_VM_GUEST_AGENT__);
  }
  const fs = yield* FileSystem.FileSystem;
  const binary = yield* checkoutGuestAgentPath;
  return yield* fs
    .readFile(binary)
    .pipe(
      Effect.mapError((cause) => new VmGuestAgentError({ step: "missing", detail: binary, cause })),
    );
});

export const makeGuestAgentDrives = Effect.fnUntraced(function* (directory: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lock = Semaphore.makeUnsafe(1);

  /** The current agent's drive, squashed first when it is new. */
  const ensure = Effect.fn("GuestAgentDrives.ensure")(function* (mksquashfs: string) {
    const fail = (step: VmGuestAgentError["step"]) => (cause: unknown) =>
      new VmGuestAgentError({ step, cause });
    // Read each time: in a checkout, a cargo build changes it under a running server.
    const binary = yield* guestAgentBinary;
    const hash = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", new Uint8Array(binary)),
    ).pipe(Effect.map((sum) => Hex.encode(new Uint8Array(sum)).slice(0, 16)));
    const drive = path.join(directory, `${hash}${DRIVE_SUFFIX}`);
    if (yield* fs.exists(drive).pipe(Effect.orElseSucceed(() => false))) return drive;
    const staging = yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.andThen(fs.makeTempDirectoryScoped({ directory, prefix: ".build-" })),
        Effect.mapError(fail("store")),
      );
    // The drive's root directory becomes /opt/t3.
    const contents = path.join(staging, "t3");
    yield* fs
      .makeDirectory(contents)
      .pipe(
        Effect.andThen(fs.chmod(contents, 0o755)),
        Effect.andThen(fs.writeFile(path.join(contents, "t3-vm-agent"), binary, { mode: 0o755 })),
        Effect.andThen(fs.chmod(path.join(contents, "t3-vm-agent"), 0o755)),
        Effect.mapError(fail("store")),
      );
    const built = path.join(staging, `drive${DRIVE_SUFFIX}`);
    yield* runImageCommand(quiet, mksquashfs, [
      contents,
      built,
      "-noappend",
      "-no-xattrs",
      "-no-progress",
      "-all-root",
    ]).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.mapError(fail("squash")),
    );
    yield* fs
      .chmod(built, 0o444)
      .pipe(Effect.andThen(fs.rename(built, drive)), Effect.mapError(fail("store")));
    return drive;
  }, Effect.scoped);

  return { ensure: (mksquashfs: string) => Semaphore.withPermit(lock, ensure(mksquashfs)) };
});
