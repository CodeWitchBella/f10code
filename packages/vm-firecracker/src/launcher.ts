/**
 * `f10-vm-launch`, which starts a rootless VM's Firecracker at the `isolated` or `contained` level,
 * and the choice of a VM's isolation level. The launcher is fixed-purpose: it runs only the pinned
 * bwrap and Firecracker, and builds their arguments itself. Its `probe` says what the host allows.
 */
import type { VmIsolation, VmIsolationLevel } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { JAILER_DIRECTORY } from "./jailer.ts";

export const LAUNCHER = "f10-vm-launch";

/** Where a root install (Ubuntu's) puts it, under an AppArmor profile granting user namespaces. */
export const SYSTEM_LAUNCHER = `${JAILER_DIRECTORY}/${LAUNCHER}`;

/** Where the root-installed launcher would be; tests point it elsewhere. */
export const VmLauncherHost = Context.Reference<{ readonly systemLauncher: string }>(
  "@t3tools/vm-firecracker/launcher/VmLauncherHost",
  { defaultValue: () => ({ systemLauncher: SYSTEM_LAUNCHER }) },
);

/** A T3 home's user-owned copies of the launcher and bwrap. */
export const vmBinDirectory = (baseDir: string, path: Path.Path) => path.join(baseDir, "vm", "bin");

const SubidRange = Schema.Struct({ start: Schema.Int, count: Schema.Int });
export type SubidRange = typeof SubidRange.Type;

/** What `f10-vm-launch probe` prints. `landlockAbi` is 0 or null without Landlock. */
export const LauncherProbe = Schema.Struct({
  landlockAbi: Schema.NullOr(Schema.Number),
  userns: Schema.Boolean,
  subuid: Schema.NullOr(SubidRange),
  subgid: Schema.NullOr(SubidRange),
  kvm: Schema.Boolean,
  containedSandbox: Schema.Boolean,
  version: Schema.String,
});
export type LauncherProbe = typeof LauncherProbe.Type;
const decodeProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(LauncherProbe));

const PROBE_TIMEOUT = "5 seconds";

/**
 * Isolated VMs take host ids from the top of the user's subordinate range, at most one per id in
 * its top half, so they rarely meet rootless Podman's, which start at the bottom. useradd gives
 * 65536; less is refused rather than leaving too few slots.
 */
export const MIN_SUBID_COUNT = 65_536;

/** How many slots an isolated VM's ids allow: half the smaller range. */
export const isolatedSlotCapacity = (subuid: SubidRange, subgid: SubidRange) =>
  Math.floor(Math.min(subuid.count, subgid.count) / 2);

/** The host uid and gid slot `slot`'s VM runs as; the launcher maps the same. */
export const isolatedVmIds = (subuid: SubidRange, subgid: SubidRange, slot: number) => ({
  uid: subuid.start + subuid.count - 1 - slot,
  gid: subgid.start + subgid.count - 1 - slot,
});

/** The launcher's arguments for each level, as its CLI contract fixes them. */
export const launcherArguments = (
  input:
    | {
        readonly level: "isolated";
        readonly slot: number;
        readonly slotDirectory: string;
        readonly firecracker: string;
        readonly bwrap: string;
      }
    | {
        readonly level: "contained";
        readonly slotDirectory: string;
        readonly firecracker: string;
      },
): ReadonlyArray<string> =>
  input.level === "isolated"
    ? [
        "isolated",
        "--slot",
        String(input.slot),
        "--slot-dir",
        input.slotDirectory,
        "--firecracker",
        input.firecracker,
        "--bwrap",
        input.bwrap,
      ]
    : ["contained", "--slot-dir", input.slotDirectory, "--firecracker", input.firecracker];

/**
 * The launcher and bwrap this server uses: the root-installed launcher when there is one, else the
 * T3 home's. Undefined `launcher` when neither exists.
 */
export const findLauncher = Effect.fn("VmLauncher.find")(function* (baseDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* VmLauncherHost;
  const bin = vmBinDirectory(baseDir, path);
  const own = path.join(bin, LAUNCHER);
  const executable = (file: string) =>
    fs.stat(file).pipe(
      Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
  const launcher = (yield* executable(host.systemLauncher))
    ? host.systemLauncher
    : (yield* executable(own))
      ? own
      : undefined;
  return { launcher, searched: own, bwrap: path.join(bin, "bwrap") };
});

/** `launcher probe`'s answer, or why there is none. */
export const probeLauncher = Effect.fn("VmLauncher.probe")(
  function* (launcher: string) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(launcher, ["probe"], {
        env: { PATH: "/usr/bin:/bin" },
        extendEnv: false,
        stdin: "ignore",
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return { error: `\`${launcher} probe\` exited with code ${exitCode}.` };
    return yield* decodeProbe(stdout.trim()).pipe(
      Effect.map((probe): LauncherProbe | { readonly error: string } => probe),
      Effect.orElseSucceed(() => ({ error: `\`${launcher} probe\` printed no valid answer.` })),
    );
  },
  Effect.scoped,
  Effect.timeoutOption(PROBE_TIMEOUT),
  Effect.map((answer) =>
    answer._tag === "Some" ? answer.value : { error: `\`${LAUNCHER} probe\` did not answer.` },
  ),
  Effect.catch((cause) => Effect.succeed({ error: `Could not run ${LAUNCHER}: ${cause.message}` })),
);

/**
 * A free subordinate id range for a `usermod` fix: the first whole 65536 at or above 100000 past
 * every range `/etc/subuid` and `/etc/subgid` already give.
 */
export const freeSubidRange = (files: ReadonlyArray<string>) => {
  let end = 100_000;
  for (const line of files.flatMap((text) => text.split("\n"))) {
    const [, start = "", count = ""] = line.trim().split(":");
    const last = Number(start) + Number(count);
    if (/^[0-9]+$/u.test(start) && /^[0-9]+$/u.test(count) && last > end) end = last;
  }
  const start = Math.ceil(end / MIN_SUBID_COUNT) * MIN_SUBID_COUNT;
  return `${start}-${start + MIN_SUBID_COUNT - 1}`;
};

export interface IsolationChoiceInput {
  /** The jailer setup works and isn't ignored. */
  readonly jailed: boolean;
  /** Its install command, the fix while `vmRequireJailer` demands it. */
  readonly installJailerCommand: string;
  readonly required: boolean;
  /** `vmRequireJailer`'s strongest level once the jailer is ignored is `isolated`. */
  readonly jailerIgnored: boolean;
  readonly probe: LauncherProbe | { readonly error: string } | undefined;
  /** Where the launcher was looked for, when it wasn't found. */
  readonly launcherSearched: string;
  /** The command that sets up `isolated` where user namespaces need a root step (Ubuntu). */
  readonly installIsolatedCommand: string | undefined;
  /** What `usermod --add-subuids` would add; see `freeSubidRange`. */
  readonly freeSubids: string;
}

const refuse = (
  reason: NonNullable<VmIsolation["reason"]>,
  detail?: string,
  fixCommand?: string,
): VmIsolation => ({
  reason,
  ...(detail === undefined ? {} : { detail }),
  ...(fixCommand === undefined ? {} : { fixCommand }),
});

/**
 * The strongest level a VM can start at now: `jailed` while the jailer works, then `isolated`
 * where user namespaces and a big enough subordinate range allow it, then `contained` only where
 * systemd sandboxes a user unit. `required` refuses anything below the strongest level there is.
 */
export const chooseIsolation = (input: IsolationChoiceInput): VmIsolation => {
  if (input.jailed) return { level: "jailed" };
  if (input.required && !input.jailerIgnored) {
    return refuse("jailer-required", undefined, input.installJailerCommand);
  }
  const probe = input.probe;
  if (probe === undefined) {
    return refuse("launcher-missing", `${input.launcherSearched} is missing.`);
  }
  if ("error" in probe) return refuse("launcher-missing", probe.error);
  if (probe.landlockAbi === null || probe.landlockAbi < 1) return refuse("landlock-unavailable");
  const { subuid, subgid } = probe;
  const whyNotIsolated: VmIsolation = !probe.userns
    ? refuse("userns-unavailable", undefined, input.installIsolatedCommand)
    : subuid === null ||
        subgid === null ||
        subuid.count < MIN_SUBID_COUNT ||
        subgid.count < MIN_SUBID_COUNT
      ? refuse(
          "subids-missing",
          `/etc/subuid has ${subuid?.count ?? 0} ids and /etc/subgid ${subgid?.count ?? 0} for this user; isolated VMs need ${MIN_SUBID_COUNT} of each.`,
          `sudo usermod --add-subuids ${input.freeSubids} --add-subgids ${input.freeSubids} "$USER"`,
        )
      : { level: "isolated" };
  if (whyNotIsolated.level !== undefined || input.required) return whyNotIsolated;
  if (!probe.containedSandbox) {
    const notContained =
      "systemd can't sandbox a user service here, so VMs can't run contained either.";
    return {
      ...whyNotIsolated,
      detail:
        whyNotIsolated.detail === undefined
          ? notContained
          : `${whyNotIsolated.detail} ${notContained}`,
    };
  }
  return { ...whyNotIsolated, level: "contained" satisfies VmIsolationLevel };
};
