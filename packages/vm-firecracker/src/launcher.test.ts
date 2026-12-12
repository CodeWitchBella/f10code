// oxlint-disable effecttsgo/node-builtin-import -- reads a fixture the Rust broker's tests share, before any Effect runs.
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";

import { launcherArguments } from "./launcher.ts";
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
