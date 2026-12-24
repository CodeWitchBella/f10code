// oxlint-disable effecttsgo/node-builtin-import -- reads a fixture the Rust broker's tests share, before any Effect runs.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { VmHostFilesSource } from "@t3tools/host-files/manifest";
import { TEST_VM_HOST_FILES } from "@t3tools/host-files/testing";
import {
  chooseIsolation,
  COMPATIBLE_LAUNCHER_VERSIONS,
  FLATPAK_VM_DIRECTORY,
  findLauncher,
  freeSubidRange,
  LAUNCHER,
  launcherArguments,
  SYSTEM_LAUNCHER,
  VmLauncherHost,
} from "./launcher.ts";
import type { BrokerHostReport, LauncherRun } from "./vmBroker.ts";
import { hostReport } from "./vmBroker.testkit.ts";
import { TRANSIENT_UNIT } from "./systemdUnits.ts";
import { HostCommand } from "./hostCommand.ts";
import { ISOLATED_UNIT_SANDBOX, VM_UNIT_DESCRIPTION, vmExecStart } from "./vmLayout.ts";

interface GoldenCase {
  readonly input: {
    readonly launcher: string;
    readonly slot: number;
    readonly slotDirectory: string;
    readonly firecracker: string;
    readonly bwrap: string;
    readonly writableSetup: boolean;
  };
  readonly execStart: { readonly path: string; readonly argv: ReadonlyArray<string> };
  readonly sandbox: Readonly<Record<string, string>>;
  readonly properties: Readonly<Record<string, string>>;
}

describe("the host VM broker's units", () => {
  it("start isolated VMs as this server does", () => {
    const golden: ReadonlyArray<GoldenCase> = JSON.parse(
      NodeFS.readFileSync(
        new URL("../../../nix/f10-vm-launch/src/broker-golden.json", import.meta.url),
        "utf8",
      ),
    );
    assert.isNotEmpty(golden);
    for (const { input, execStart, sandbox, properties } of golden) {
      assert.deepStrictEqual(
        vmExecStart([input.launcher, ...launcherArguments({ level: "isolated", ...input })]),
        execStart,
      );
      assert.deepStrictEqual({ ...ISOLATED_UNIT_SANDBOX }, sandbox);
      // The runtime's unit runs in the slot directory it passes as --slot-dir.
      assert.deepStrictEqual(
        {
          ...TRANSIENT_UNIT,
          WorkingDirectory: input.slotDirectory,
          Description: VM_UNIT_DESCRIPTION,
        },
        properties,
      );
    }
  });
});

const ISOLATED = {
  landlockAbi: 9,
  userns: true,
  newuidmap: true,
  subuid: { start: 524_288, count: 65_536 },
  subgid: { start: 524_288, count: 65_536 },
  kvm: true,
  containedSandbox: true,
  version: [...COMPATIBLE_LAUNCHER_VERSIONS][0],
  firecrackerSha256: TEST_VM_HOST_FILES.firecracker.sha256,
  bwrapSha256: TEST_VM_HOST_FILES.bwrap.sha256,
};
/** Stock Ubuntu: AppArmor keeps user namespaces from the Flatpak's launcher. */
const UBUNTU = { ...ISOLATED, userns: false };
const OWN = `${FLATPAK_VM_DIRECTORY}/${LAUNCHER}`;
const printed = (probe: object): LauncherRun => ({
  type: "exited",
  code: 0,
  stdout: JSON.stringify(probe),
});
const rootOwned = (probe: LauncherRun | null) => ({ file: true, uid: 0, mode: 0o755, probe });

/** What a sandboxed server decides from the broker's report, as the runtime asks. */
const decide = (report: BrokerHostReport) =>
  findLauncher("/unused-images", report).pipe(
    Effect.provideService(VmLauncherHost, {
      systemLauncher: SYSTEM_LAUNCHER,
      systemOwner: 0,
      binaries: FLATPAK_VM_DIRECTORY,
    }),
    Effect.provideService(VmHostFilesSource, Effect.succeed(TEST_VM_HOST_FILES)),
    Effect.map((found) => ({
      launcher: found.launcher,
      isolation: chooseIsolation({
        requireIsolation: true,
        probe: found.probe,
        launcherSearched: found.searched,
        systemLauncherRejected: found.systemRejected,
        systemLauncherUnchecked: found.systemUnchecked,
        freeSubids: freeSubidRange(report.subidRanges),
      }),
    })),
    Effect.provide(NodeServices.layer),
  );

const LAUNCHER_FIX = { type: "launcher-package", suite: "stable" } as const;
const APT_SOURCE =
  "The f10code-vm-launcher package comes from F10 Code's apt repository, which the command adds if it isn't set up.";

describe("a sandboxed server's launcher, from the host VM broker's report", () => {
  it.effect("runs the Flatpak's own launcher isolated where the host allows it", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* decide(hostReport(ISOLATED)), {
        launcher: OWN,
        isolation: { level: "isolated" },
      });
    }),
  );

  it.effect.each([
    [{ type: "timedOut" }, "`f10-vm-launch probe` did not answer."],
    [{ type: "failed", message: "ENOENT" }, "Could not run f10-vm-launch: ENOENT"],
    [{ type: "exited", code: 3, stdout: "" }, `\`${OWN} probe\` exited with code 3.`],
    [{ type: "exited", code: null, stdout: "" }, `\`${OWN} probe\` was killed by a signal.`],
    [{ type: "exited", code: 0, stdout: "{}" }, `\`${OWN} probe\` printed no valid answer.`],
  ] as const)("says why the Flatpak's launcher gave no answer: %j", ([run, detail]) =>
    Effect.gen(function* () {
      const { isolation } = yield* decide(hostReport(ISOLATED, { appLauncher: run }));
      assert.deepEqual(isolation, { reason: "launcher-missing", detail });
    }),
  );

  it.effect("never runs VMs contained, and names the fixes for isolated", () =>
    Effect.gen(function* () {
      // Contained would run here, but the sandbox has only isolated.
      const ubuntu = yield* decide(hostReport(UBUNTU));
      assert.isUndefined(ubuntu.isolation.level);
      assert.equal(ubuntu.isolation.reason, "userns-unavailable");
      assert.deepEqual(ubuntu.isolation.fix, LAUNCHER_FIX);
      assert.include(ubuntu.isolation.detail, APT_SOURCE);

      // The usermod fix skips every range the host's files give, whoever's.
      const sssd = yield* decide(
        hostReport(
          { ...ISOLATED, subuid: null, subgid: null },
          {
            subidRanges: [
              { start: 100_000, count: 65_536 },
              { start: 524_288, count: 65_536 },
            ],
          },
        ),
      );
      assert.deepEqual(sssd.isolation, {
        reason: "subids-missing",
        detail:
          "/etc/subuid has 0 ids and /etc/subgid 0 for this user; isolated VMs need 65536 of each.",
        fix: { type: "subids", first: 589_824 },
      });
    }),
  );

  it.effect("on Ubuntu, runs root's launcher only while it is root's and matches this server", () =>
    Effect.gen(function* () {
      const installed = yield* decide(
        hostReport(UBUNTU, { systemLauncher: rootOwned(printed(ISOLATED)) }),
      );
      assert.deepEqual(installed, { launcher: SYSTEM_LAUNCHER, isolation: { level: "isolated" } });

      const mismatch = (systemLauncher: BrokerHostReport["systemLauncher"]) =>
        decide(hostReport(UBUNTU, { systemLauncher })).pipe(
          Effect.map(({ launcher, isolation }) => ({ launcher, ...isolation })),
        );
      const why = (reason: string) =>
        `${SYSTEM_LAUNCHER} doesn't match this server (${reason}): F10 Code and the f10code-vm-launcher package must come from the same release. ${APT_SOURCE}`;
      const refused = (reason: string) => ({
        launcher: OWN,
        reason: "userns-unavailable" as const,
        detail: why(reason),
        fix: LAUNCHER_FIX,
      });
      assert.deepEqual(
        yield* mismatch(rootOwned(printed({ ...ISOLATED, version: "0.0.1" }))),
        refused("it is version 0.0.1"),
      );
      assert.deepEqual(
        yield* mismatch(rootOwned(printed({ ...ISOLATED, bwrapSha256: null }))),
        refused("it pins another Firecracker or bwrap"),
      );
      assert.deepEqual(
        yield* mismatch({ file: true, uid: 1000, mode: 0o755, probe: null }),
        refused("it isn't root's, or others can write it"),
      );
      assert.deepEqual(
        yield* mismatch({ file: true, uid: 0, mode: 0o777, probe: null }),
        refused("it isn't root's, or others can write it"),
      );
      assert.deepEqual(
        yield* mismatch(rootOwned({ type: "timedOut" })),
        refused("`f10-vm-launch probe` did not answer"),
      );
      // Missing: the package isn't installed, so installing it is the fix.
      const missing = yield* mismatch(null);
      assert.equal(missing.reason, "userns-unavailable");
      assert.deepEqual(missing.fix, LAUNCHER_FIX);
      assert.notInclude(missing.detail, "doesn't match");
    }),
  );
});

interface Stat {
  readonly mode: number;
  readonly uid: number;
}
const FOLDER: Stat = { mode: 0o040755, uid: 0 };
const ROOTS_FILE: Stat = { mode: 0o100755, uid: 0 };

/**
 * What a server decides on a kernel where contained VMs could run, with root's launcher installed
 * and its own copy refused user namespaces: `stat` is the user manager's answer about root's.
 */
const decideHere = Effect.fnUntraced(function* (
  stat: LauncherRun | { readonly folder: Stat; readonly file: Stat },
  probe: LauncherRun,
  requireIsolation: boolean | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const images = yield* fs.makeTempDirectoryScoped({ prefix: "f10-launcher-" });
  const systemLauncher = path.join(images, "system-launcher");
  yield* fs.writeFileString(systemLauncher, "");
  yield* fs.writeFileString(path.join(images, LAUNCHER), "");
  const run = (command: ReadonlyArray<string>): LauncherRun => {
    if (command[0] === systemLauncher) return probe;
    if (command[0] !== "/usr/bin/stat") return printed(UBUNTU);
    if ("type" in stat) return stat;
    const files = command.slice(command.indexOf("--") + 1);
    const lines = files.map((file) => {
      // `/` and the folders between are root's; the one asked about holds the launcher.
      const { mode, uid } =
        file === systemLauncher ? stat.file : file === images ? stat.folder : FOLDER;
      return `${mode.toString(16)} ${uid}\n`;
    });
    return { type: "exited", code: 0, stdout: lines.join("") };
  };
  const found = yield* findLauncher(images).pipe(
    Effect.provideService(VmLauncherHost, { systemLauncher, systemOwner: 0 }),
    Effect.provideService(HostCommand, { run: ([command = []]) => Effect.succeed(run(command)) }),
    Effect.provideService(VmHostFilesSource, Effect.succeed(TEST_VM_HOST_FILES)),
  );
  const { level, reason, detail } = chooseIsolation({
    requireIsolation,
    probe: found.probe,
    launcherSearched: found.searched,
    systemLauncherRejected: found.systemRejected,
    systemLauncherUnchecked: found.systemUnchecked,
    freeSubids: 100_000,
  });
  return { roots: found.launcher === systemLauncher, level, reason, detail: detail ?? "" };
}, Effect.scoped);

describe("root's launcher on a server's own host", () => {
  const layer = Effect.provide(NodeServices.layer);

  it.effect("runs isolated while only root can change it and the folders above it", () =>
    Effect.gen(function* () {
      const ours = printed(ISOLATED);
      const accepted = yield* decideHere({ folder: FOLDER, file: ROOTS_FILE }, ours, false);
      assert.deepEqual(accepted, { roots: true, level: "isolated", reason: undefined, detail: "" });

      for (const [folder, file] of [
        // What any owner the fence doesn't map reads as, a VM's own uid among them.
        [FOLDER, { ...ROOTS_FILE, uid: 65_534 }],
        [{ ...FOLDER, uid: 65_534 }, ROOTS_FILE],
        [FOLDER, { ...ROOTS_FILE, uid: 1000 }],
        [{ ...FOLDER, uid: 1000 }, ROOTS_FILE],
        [FOLDER, { ...ROOTS_FILE, mode: 0o100775 }],
        [{ ...FOLDER, mode: 0o040777 }, ROOTS_FILE],
        // Links, which their owner can point elsewhere after the check.
        [FOLDER, { ...ROOTS_FILE, mode: 0o120755 }],
        [{ ...FOLDER, mode: 0o120755 }, ROOTS_FILE],
      ] as const) {
        const refused = yield* decideHere({ folder, file }, ours, false);
        assert.isFalse(refused.roots);
        assert.notEqual(refused.level, "isolated");
        assert.include(refused.detail, "or others can write it");
      }
    }).pipe(layer),
  );

  it.effect("starts no weaker VM when root's launcher couldn't be checked", () =>
    Effect.gen(function* () {
      const fine = { folder: FOLDER, file: ROOTS_FILE };
      const lost: LauncherRun = {
        type: "failed",
        message: "Could not reach the systemd user manager.",
      };
      for (const [stat, probe, why] of [
        [lost, lost, "Could not reach the systemd user manager"],
        [{ type: "timedOut" }, lost, "did not answer in time"],
        [{ type: "exited", code: 1, stdout: "" }, lost, "its owner could not be read"],
        [{ type: "exited", code: 0, stdout: "81ed 0\n" }, lost, "its owner could not be read"],
        [fine, lost, "Could not reach the systemd user manager"],
        [fine, { type: "timedOut" }, "did not answer"],
        [fine, { type: "exited", code: 126, stdout: "" }, "exited with code 126"],
        // Lost, or mixed with something else's output.
        [fine, { type: "exited", code: 0, stdout: "" }, "printed no valid answer"],
        [
          fine,
          { type: "exited", code: 0, stdout: `warning\n${JSON.stringify(ISOLATED)}` },
          "printed no valid answer",
        ],
      ] as const) {
        const { roots, level, reason, detail } = yield* decideHere(stat, probe, false);
        assert.deepEqual([roots, level, reason], [false, undefined, "launcher-missing"]);
        assert.include(detail, "is installed, but could not be checked: ");
        assert.include(detail, why);
      }
    }).pipe(layer),
  );

  it.effect(
    "runs contained beside a root launcher that doesn't match only if the user chose so",
    () =>
      Effect.gen(function* () {
        for (const [file, version, why] of [
          [ROOTS_FILE, "0.0.1", "it is version 0.0.1"],
          [{ ...ROOTS_FILE, uid: 1000 }, ISOLATED.version, "it isn't root's"],
        ] as const) {
          const decideWith = (requireIsolation: boolean | undefined) =>
            decideHere(
              { folder: FOLDER, file },
              printed({ ...ISOLATED, version }),
              requireIsolation,
            );
          const chosen = yield* decideWith(false);
          assert.equal(chosen.level, "contained");
          assert.include(chosen.detail, why);

          const unset = yield* decideWith(undefined);
          assert.deepEqual([unset.level, unset.reason], [undefined, "userns-unavailable"]);
          assert.include(unset.detail, why);
          assert.include(unset.detail, "update the f10code-vm-launcher package");
        }
      }).pipe(layer),
  );
});
