/**
 * `f10-vm-launch`, which starts a rootless VM's Firecracker at the `isolated` or `contained` level,
 * and the choice of a VM's isolation level. The launcher is fixed-purpose: it runs only the pinned
 * bwrap and Firecracker, and builds their arguments itself. Its `probe` says what the host allows.
 */
import type { VmIsolation, VmIsolationLevel } from "@t3tools/contracts";
import { WEBSITE_URL } from "@t3tools/shared/distribution";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { vmHostFiles } from "@t3tools/host-files/manifest";
import type { BrokerHostReport, LauncherRun, VmBrokerHost } from "./vmBroker.ts";

export const LAUNCHER = "f10-vm-launch";

/** Root's folder for F10 Code's VM files, which the `f10code-vm-launcher` package installs. */
export const SYSTEM_VM_DIRECTORY = "/usr/libexec/f10-vm";

/**
 * Where the Flatpak ships the launcher, bwrap and Firecracker, which the host VM broker runs from
 * the app's deploy folder; a sandboxed server's own copies, read-only to it.
 */
export const FLATPAK_VM_DIRECTORY = "/app/libexec/f10-vm";

/** Where a root install (Ubuntu's) puts it, under an AppArmor profile granting user namespaces. */
export const SYSTEM_LAUNCHER = `${SYSTEM_VM_DIRECTORY}/${LAUNCHER}`;

/** The apt package of the root-installed launcher, from F10 Code's apt repository. */
export const LAUNCHER_PACKAGE = "f10code-vm-launcher";

/** F10 Code's apt suite, which must be the server's own release track for the launcher to match. */
export type LauncherAptSuite = "stable" | "nightly";

const APT_SOURCES_FILE = "/etc/apt/sources.list.d/f10code.sources";
const APT_KEYRING = "/usr/share/keyrings/f10code-archive-keyring.gpg";

/**
 * Installs the root-installed launcher, or updates one this server can't use, first adding F10
 * Code's apt repository when it isn't set up. One `sh -c` line, so it also pastes into fish.
 */
export const launcherPackageCommand = (suite: LauncherAptSuite) => {
  const sources = [
    "Types: deb",
    `URIs: ${WEBSITE_URL}/apt`,
    `Suites: ${suite}`,
    "Components: main",
    `Signed-By: ${APT_KEYRING}`,
  ]
    .map((line) => `"${line}"`)
    .join(" ");
  return [
    `test -e ${APT_SOURCES_FILE} || sudo sh -c 'install -d /usr/share/keyrings && curl -fsSL ${WEBSITE_URL}/apt/f10code-archive-keyring.gpg -o ${APT_KEYRING} && printf "%s\\n" ${sources} > ${APT_SOURCES_FILE}'`,
    `sudo apt update && sudo apt install ${LAUNCHER_PACKAGE}`,
  ].join("\n");
};

export const UPDATE_LAUNCHER_PACKAGE_COMMAND = launcherPackageCommand("stable");

const LAUNCHER_PACKAGE_SOURCE = `The ${LAUNCHER_PACKAGE} package comes from F10 Code's apt repository, which the command adds if it isn't set up.`;

/**
 * Root-installed launcher versions (their Cargo version) this server drives. Bumping the Cargo
 * version is how a launcher change becomes incompatible with servers that predate it.
 */
export const COMPATIBLE_LAUNCHER_VERSIONS: ReadonlySet<string> = new Set(["0.1.0"]);

/**
 * Host VM broker protocols (its hello's `protocol`) a sandboxed server speaks. The broker holds no
 * such list: it answers only its own, so the server decides.
 */
export const COMPATIBLE_BROKER_PROTOCOLS: ReadonlySet<number> = new Set([1]);

/** Where the root-installed launcher would be and who owns it; tests point it elsewhere. */
export const VmLauncherHost = Context.Reference<{
  readonly systemLauncher: string;
  readonly systemOwner: number;
  /** The user's isolated slot map; unset, {@link isolatedSlotMapDirectory}. */
  readonly slotMap?: string | undefined;
  /** Where this server's own launcher, bwrap and Firecracker are; unset, its image folder. */
  readonly binaries?: string | undefined;
  /**
   * A sandboxed server's host VM broker, whose report stands in for this host's facts, and which
   * runs VMs only isolated; unset, this host is checked.
   */
  readonly broker?: VmBrokerHost | undefined;
}>("@t3tools/vm-firecracker/launcher/VmLauncherHost", {
  defaultValue: () => ({ systemLauncher: SYSTEM_LAUNCHER, systemOwner: 0 }),
});

/**
 * The isolated slot map: the user's, not a T3 home's, as the subordinate ids its slots name are.
 * Every T3 home of the user (a `vm:prove` home beside the app's) takes its slots from it.
 */
export const isolatedSlotMapDirectory = (
  environment: Readonly<Record<string, string | undefined>>,
  home: string,
  path: Path.Path,
) => {
  const state = environment.XDG_STATE_HOME;
  const base =
    state !== undefined && path.isAbsolute(state) ? state : path.join(home, ".local", "state");
  return path.join(base, "f10-vm", "isolated-slots");
};

const SubidRange = Schema.Struct({ start: Schema.Int, count: Schema.Int });
export type SubidRange = typeof SubidRange.Type;

/**
 * What `f10-vm-launch probe` prints. `landlockAbi` is 0 without Landlock. `userns`: the launcher
 * gets a user namespace with capabilities. `newuidmap`: newuidmap and newgidmap are root's and
 * privileged. `kvm`: a uid with no groups can open /dev/kvm. `containedSandbox`: `contained` can
 * run: systemd can sandbox a user unit, and Landlock is at {@link CONTAINED_LANDLOCK_ABI}.
 */
export const LauncherProbe = Schema.Struct({
  landlockAbi: Schema.Int,
  userns: Schema.Boolean,
  newuidmap: Schema.Boolean,
  subuid: Schema.NullOr(SubidRange),
  subgid: Schema.NullOr(SubidRange),
  kvm: Schema.Boolean,
  containedSandbox: Schema.Boolean,
  version: Schema.String,
  /** Its pins: a root-installed launcher counts only with this server's. */
  firecrackerSha256: Schema.NullOr(Schema.String),
  bwrapSha256: Schema.NullOr(Schema.String),
});
export type LauncherProbe = typeof LauncherProbe.Type;
const decodeProbe = Schema.decodeUnknownEffect(Schema.fromJsonString(LauncherProbe));

const PROBE_TIMEOUT = "5 seconds";

/**
 * A contained VM runs as the user: only Landlock's `RESOLVE_UNIX` (ABI 9, Linux 7.1) keeps it from
 * connecting to the user's bus and docker.sock, and its signal scope (ABI 6) from signalling the
 * user's processes. The launcher refuses `contained` below it.
 */
export const CONTAINED_LANDLOCK_ABI = 9;

/**
 * Isolated VMs take host ids from the top of the user's subordinate range, at most one per id in
 * its top half. Rootless Podman maps the whole range by default, so a container uid can be a VM's
 * (65534, `nobody`, is slot 2's with 65536 ids); it shares no path or PID namespace with the VM.
 * useradd gives 65536; less is refused rather than leaving too few slots.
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
        readonly writableSetup: boolean;
      }
    | {
        readonly level: "contained";
        readonly slotDirectory: string;
        readonly firecracker: string;
        readonly writableSetup: boolean;
      },
): ReadonlyArray<string> => [
  ...(input.level === "isolated"
    ? ["isolated", "--slot", String(input.slot), "--slot-dir", input.slotDirectory]
    : ["contained", "--slot-dir", input.slotDirectory]),
  "--firecracker",
  input.firecracker,
  ...(input.level === "isolated" ? ["--bwrap", input.bwrap] : []),
  // A setup build writes its image, `setup.img`.
  ...(input.writableSetup ? ["--writable-setup"] : []),
];

/** Why the launcher exited before Firecracker ran (its exit codes 64 to 72), as `main.rs` lists them. */
export const launcherExitReason = (code: number): string | undefined => {
  switch (code) {
    case 64:
      return `${LAUNCHER} refused its arguments.`;
    case 65:
      return "The server's user has no /etc/subuid or /etc/subgid line, or too few ids in it for the VM's slot.";
    case 66:
      return "The VM's folder is missing, not the server's user's, or reached through a symlink.";
    case 67:
      return `Firecracker or bwrap isn't the build ${LAUNCHER} pins.`;
    case 68:
      return "Landlock is unavailable, or didn't apply.";
    case 69:
      return "The launcher couldn't get its user namespace or map the VM's ids: newuidmap or newgidmap is missing or refused, or AppArmor restricts user namespaces.";
    case 70:
      return `Contained VMs need a systemd user service whose sandbox applies and Landlock ABI ${CONTAINED_LANDLOCK_ABI} (Linux 7.1) or later, which this host doesn't have.`;
    case 71:
      return `A system call ${LAUNCHER} needs failed.`;
    case 72:
      return `${LAUNCHER} is setuid or setgid, and refuses to run so.`;
    default:
      return undefined;
  }
};

type ProbeAnswer = LauncherProbe | { readonly error: string };

/** What a run of `launcher probe` says, here or by the host VM broker. */
const probeAnswer = (launcher: string, run: LauncherRun): Effect.Effect<ProbeAnswer> => {
  switch (run.type) {
    case "timedOut":
      return Effect.succeed({ error: `\`${LAUNCHER} probe\` did not answer.` });
    case "failed":
      return Effect.succeed({ error: `Could not run ${LAUNCHER}: ${run.message}` });
    case "exited":
      if (run.code !== 0) {
        return Effect.succeed({
          error:
            run.code === null
              ? `\`${launcher} probe\` was killed by a signal.`
              : `\`${launcher} probe\` exited with code ${run.code}.`,
        });
      }
      return decodeProbe(run.stdout.trim()).pipe(
        Effect.map((probe): ProbeAnswer => probe),
        Effect.orElseSucceed(() => ({ error: `\`${launcher} probe\` printed no valid answer.` })),
      );
  }
};

/** `launcher probe`'s answer, or why there is none. */
const probeLauncher = Effect.fn("VmLauncher.probe")(function* (launcher: string) {
  const run = yield* Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(launcher, ["probe"], {
        env: { PATH: "/usr/bin:/bin" },
        extendEnv: false,
        stdin: "ignore",
      }),
    );
    const [stdout, code] = yield* Effect.all(
      [child.stdout.pipe(Stream.decodeText(), Stream.mkString), child.exitCode],
      { concurrency: "unbounded" },
    );
    return { type: "exited", code, stdout } satisfies LauncherRun;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(PROBE_TIMEOUT),
    Effect.map((exited): LauncherRun =>
      exited._tag === "Some" ? exited.value : { type: "timedOut" },
    ),
    Effect.catch((cause) =>
      Effect.succeed<LauncherRun>({ type: "failed", message: cause.message }),
    ),
  );
  return yield* probeAnswer(launcher, run);
});

/**
 * Why root's launcher can't be used, or its probe when it can, from what is known of its file
 * (undefined when it can't be stat'ed): this host's, or the host VM broker's.
 */
const judgeSystemLauncher = Effect.fnUntraced(function* <R>(
  file:
    | { readonly file: boolean; readonly uid: number | undefined; readonly mode: number }
    | undefined,
  runProbe: Effect.Effect<ProbeAnswer, never, R>,
) {
  const host = yield* VmLauncherHost;
  if (file === undefined) return { rejected: undefined };
  const rootOnly = file.file && file.uid === host.systemOwner && (file.mode & 0o022) === 0;
  if (!rootOnly) return { rejected: "it isn't root's, or others can write it" };
  const probe = yield* runProbe;
  if ("error" in probe) return { rejected: probe.error.replace(/\.$/u, "") };
  if (!COMPATIBLE_LAUNCHER_VERSIONS.has(probe.version)) {
    return { rejected: `it is version ${probe.version}` };
  }
  const pins = yield* vmHostFiles.pipe(Effect.option);
  if (
    Option.isNone(pins) ||
    probe.firecrackerSha256 !== pins.value.firecracker.sha256 ||
    probe.bwrapSha256 !== pins.value.bwrap.sha256
  ) {
    return { rejected: "it pins another Firecracker or bwrap" };
  }
  return { probe };
});

const checkSystemLauncher = Effect.fnUntraced(function* (reported: BrokerHostReport | undefined) {
  const host = yield* VmLauncherHost;
  if (reported !== undefined) {
    const found = reported.systemLauncher ?? undefined;
    return yield* judgeSystemLauncher(
      found,
      found?.probe == null
        ? Effect.succeed({ error: `${host.systemLauncher} was not probed.` })
        : probeAnswer(host.systemLauncher, found.probe),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(host.systemLauncher).pipe(Effect.option);
  return yield* judgeSystemLauncher(
    Option.isNone(info)
      ? undefined
      : {
          file: info.value.type === "File",
          uid: Option.getOrUndefined(info.value.uid),
          mode: info.value.mode,
        },
    probeLauncher(host.systemLauncher),
  );
});

/**
 * The launcher a start uses, its probe, and its bwrap: the root-installed one while it is root's,
 * not writable by others, compatible and built with this server's pins; else this server's own
 * (none while it is missing): the image folder's, or the Flatpak's. `systemRejected` says why not
 * root's. `reported`: the host VM broker ran both on the host instead.
 */
export const findLauncher = Effect.fn("VmLauncher.find")(function* (
  imageDirectory: string,
  reported?: BrokerHostReport,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const host = yield* VmLauncherHost;
  const binaries = host.binaries ?? imageDirectory;
  const own = path.join(binaries, LAUNCHER);
  const bwrap = path.join(binaries, "bwrap");
  const system = yield* checkSystemLauncher(reported);
  if ("probe" in system) {
    return {
      launcher: host.systemLauncher,
      probe: system.probe,
      searched: own,
      bwrap,
      systemRejected: undefined,
    };
  }
  const ownExists =
    reported !== undefined || (yield* fs.exists(own).pipe(Effect.orElseSucceed(() => false)));
  return {
    launcher: ownExists ? own : undefined,
    probe: !ownExists
      ? undefined
      : reported === undefined
        ? yield* probeLauncher(own)
        : yield* probeAnswer(own, reported.appLauncher),
    searched: own,
    bwrap,
    systemRejected:
      system.rejected === undefined
        ? undefined
        : `${host.systemLauncher} doesn't match this server (${system.rejected}): F10 Code and the ${LAUNCHER_PACKAGE} package must come from the same release.`,
  };
});

/** Every range in the texts of `/etc/subuid` and `/etc/subgid`, whoever's. */
export const subidRangesIn = (files: ReadonlyArray<string>): ReadonlyArray<SubidRange> =>
  files.flatMap((text) =>
    text.split("\n").flatMap((line) => {
      const [, start = "", count = ""] = line.trim().split(":");
      return /^[0-9]+$/u.test(start) && /^[0-9]+$/u.test(count)
        ? [{ start: Number(start), count: Number(count) }]
        : [];
    }),
  );

/**
 * A free subordinate id range for a `usermod` fix: the first whole 65536 at or above 100000 past
 * every range `/etc/subuid` and `/etc/subgid` already give.
 */
export const freeSubidRange = (ranges: ReadonlyArray<SubidRange>) => {
  let end = 100_000;
  for (const { start, count } of ranges) end = Math.max(end, start + count);
  const start = Math.ceil(end / MIN_SUBID_COUNT) * MIN_SUBID_COUNT;
  return `${start}-${start + MIN_SUBID_COUNT - 1}`;
};

export interface IsolationChoiceInput {
  /** `vmRequireIsolation`: refuse anything below `isolated`. */
  readonly required: boolean;
  readonly probe: LauncherProbe | { readonly error: string } | undefined;
  /** Where the launcher was looked for, when it wasn't found. */
  readonly launcherSearched: string;
  /** Why a root-installed launcher didn't count; updating its package (or F10 Code) is then the fix. */
  readonly systemLauncherRejected?: string | undefined;
  /** What `usermod --add-subuids` would add; see `freeSubidRange`. */
  readonly freeSubids: string;
  /** Unset, stable. */
  readonly aptSuite?: LauncherAptSuite | undefined;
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
 * The strongest level a VM can start at now: `isolated` where user namespaces and a big enough
 * subordinate range allow it, then `contained` only where systemd sandboxes a user unit.
 * `required` refuses `contained`.
 */
export const chooseIsolation = (input: IsolationChoiceInput): VmIsolation => {
  const probe = input.probe;
  if (probe === undefined) {
    return refuse("launcher-missing", `${input.launcherSearched} is missing.`);
  }
  if ("error" in probe) return refuse("launcher-missing", probe.error);
  if (probe.landlockAbi < 1) return refuse("landlock-unavailable");
  const { subuid, subgid } = probe;
  const hostMissing = [
    probe.userns
      ? undefined
      : "The launcher can't have a user namespace with capabilities: AppArmor restricts them, or they're turned off.",
    probe.newuidmap
      ? undefined
      : "/usr/bin/newuidmap and /usr/bin/newgidmap are missing, or not root's setuid helpers (the uidmap package).",
    probe.kvm
      ? undefined
      : "/dev/kvm isn't open to every user, as each isolated VM's own uid needs.",
  ].filter((line) => line !== undefined);
  const whyNotIsolated: VmIsolation =
    hostMissing.length > 0
      ? refuse(
          "userns-unavailable",
          `${input.systemLauncherRejected ?? hostMissing.join(" ")} ${LAUNCHER_PACKAGE_SOURCE}`,
          launcherPackageCommand(input.aptSuite ?? "stable"),
        )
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
  if (!probe.containedSandbox || probe.landlockAbi < CONTAINED_LANDLOCK_ABI) {
    const notContained =
      probe.landlockAbi < CONTAINED_LANDLOCK_ABI
        ? `VMs can't run contained either: that needs Landlock ABI ${CONTAINED_LANDLOCK_ABI} (Linux 7.1) or later, to keep them from the user's sockets and processes, and this kernel has ABI ${probe.landlockAbi}.`
        : "systemd can't sandbox a user service here, so VMs can't run contained either.";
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

/** The level a start uses now, and the launcher it uses, from the launcher's probe. */
export const currentIsolation = Effect.fn("VmLauncher.currentIsolation")(function* (input: {
  readonly imageDirectory: string;
  readonly requireIsolation: boolean;
  readonly aptSuite: LauncherAptSuite | undefined;
  /** The host VM broker's report, for a sandboxed server. */
  readonly reported?: BrokerHostReport | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const { reported } = input;
  const found = yield* findLauncher(input.imageDirectory, reported);
  const subids =
    reported?.subidRanges ??
    subidRangesIn(
      yield* Effect.forEach(["/etc/subuid", "/etc/subgid"], (file) =>
        fs.readFileString(file).pipe(Effect.orElseSucceed(() => "")),
      ),
    );
  const isolation = chooseIsolation({
    // A sandboxed server runs VMs isolated only, whatever the setting says.
    required: input.requireIsolation || reported !== undefined,
    probe: found.probe,
    launcherSearched: found.searched,
    systemLauncherRejected: found.systemRejected,
    freeSubids: freeSubidRange(subids),
    aptSuite: input.aptSuite,
  });
  return { found, isolation };
});

/** Why no VM starts at `isolation`, with its fix, for errors and the CLI. */
export const isolationRefusal = (isolation: VmIsolation): string => {
  const fix =
    isolation.fixCommand === undefined
      ? ""
      : ` Run \`${isolation.fixCommand}\` in a terminal on the server's host.`;
  const detail = isolation.detail === undefined ? "" : ` ${isolation.detail}`;
  switch (isolation.reason) {
    case "launcher-missing":
      return `VMs start through ${LAUNCHER}, which this server can't run.${detail}`;
    case "landlock-unavailable":
      return "VMs need Landlock, which this host's kernel doesn't enable.";
    case "userns-unavailable":
      return `This host isn't set up for isolated VMs.${detail}${fix}`;
    case "subids-missing":
      return `Isolated VMs need subordinate ids of the server's user.${detail}${fix}`;
    default:
      return "This server can't isolate VMs.";
  }
};
