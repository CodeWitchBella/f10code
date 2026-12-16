// oxlint-disable effecttsgo/node-builtin-import -- reads a fixture the Rust broker's tests share, before any Effect runs.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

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
  UPDATE_LAUNCHER_PACKAGE_COMMAND,
  VmLauncherHost,
} from "./launcher.ts";
import type { BrokerHostReport, LauncherRun } from "./vmBroker.ts";
import { hostReport } from "./vmBroker.testkit.ts";
import { TRANSIENT_UNIT } from "./systemdUnits.ts";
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
        required: true,
        probe: found.probe,
        launcherSearched: found.searched,
        systemLauncherRejected: found.systemRejected,
        freeSubids: freeSubidRange(report.subidRanges),
      }),
    })),
    Effect.provide(NodeServices.layer),
  );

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
      assert.equal(ubuntu.isolation.fixCommand, UPDATE_LAUNCHER_PACKAGE_COMMAND);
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
        fixCommand: 'sudo usermod --add-subuids 589824-655359 --add-subgids 589824-655359 "$USER"',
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
        fixCommand: UPDATE_LAUNCHER_PACKAGE_COMMAND,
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
      assert.equal(missing.fixCommand, UPDATE_LAUNCHER_PACKAGE_COMMAND);
      assert.notInclude(missing.detail, "doesn't match");
    }),
  );
});
