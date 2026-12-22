// oxlint-disable effecttsgo/node-builtin-import -- Spawns a real process tree for /proc.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import { stopChildProcessesBeforeExit, stopZygotesBeforeExit } from "./DesktopExitChildren.ts";

const isRunning = (pid: number) => {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    return !"ZX".includes(stat.charAt(stat.lastIndexOf(")") + 2));
  } catch {
    return false;
  }
};

describe.runIf(NodeFS.existsSync("/proc/self/task"))("stopChildProcessesBeforeExit", () => {
  it("kills zygote children before returning and leaves other helpers running", async () => {
    const spawnTitled = async (title: string) => {
      const child = NodeChildProcess.spawn("sleep", ["60"], { argv0: title, stdio: "ignore" });
      await new Promise((resolve) => child.once("spawn", resolve));
      return child;
    };
    // Chromium rewrites a zygote's argv into one space-separated title.
    const zygote = await spawnTitled("/opt/T3 Code/t3code --type=zygote --no-sandbox");
    const utility = await spawnTitled("/opt/T3 Code/t3code --type=utility");
    try {
      stopZygotesBeforeExit(process.pid);

      assert.isFalse(isRunning(zygote.pid!));
      assert.isTrue(isRunning(utility.pid!));
    } finally {
      zygote.kill("SIGKILL");
      utility.kill("SIGKILL");
    }
  });

  it.each([
    { forced: false, signal: "HUP" },
    { forced: true, signal: "TERM" },
  ])("asks the gateway to stop with SIG$signal when forced is $forced", async (quit) => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-exit-children-"));
    const gateway = NodePath.join(dir, "f10-gateway");
    const got = NodePath.join(dir, "got");
    NodeFS.writeFileSync(
      gateway,
      `#!/bin/sh\nfor s in HUP TERM; do trap "echo $s > '${got}'; exit" $s; done\necho ready\nwhile :; do sleep 0.05; done\n`,
      { mode: 0o755 },
    );
    const desktop = NodeChildProcess.spawn("sh", ["-c", `"${gateway}" & wait`], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    try {
      await new Promise((resolve) => desktop.stdout.once("data", resolve));
      assert.deepEqual(stopChildProcessesBeforeExit(desktop.pid!, quit), []);
      assert.equal(NodeFS.readFileSync(got, "utf8").trim(), quit.signal);
    } finally {
      desktop.kill("SIGKILL");
      NodeFS.rmSync(dir, { recursive: true });
    }
  });
});
