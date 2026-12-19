// oxlint-disable-next-line effecttsgo/node-builtin-import -- Watches the PID of a process that execs twice.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { gatewayRunArgs } from "./gatewayEntry.ts";

it.layer(NodeServices.layer)("starting Node under f10-gateway", (it) => {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- execve and /bin/sh are POSIX-only.
  it.effect.skipIf(process.platform === "win32")(
    "a foreground serve keeps its PID through the gateway and back into Node",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-gateway-exec-" });
        const gatewayPid = path.join(dir, "gateway.pid");
        const nodePid = path.join(dir, "node.pid");
        // Like `f10-gateway run`: records itself, then execs what follows `--` as Node.
        const gateway = path.join(dir, "f10-gateway");
        yield* fs.writeFileString(
          gateway,
          `#!/bin/sh\necho $$ > '${gatewayPid}'\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`,
        );
        yield* fs.chmod(gateway, 0o755);
        const args = gatewayRunArgs({
          gatewayStateDir: path.join(dir, "gateway"),
          nodeStateDir: path.join(dir, "userdata"),
          command: [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(nodePid)}, String(process.pid))`,
          ],
        });
        // As `execUnderGateway` does from `t3 serve`.
        const serve = NodeChildProcess.spawn(
          process.execPath,
          [
            "-e",
            `process.execve(${JSON.stringify(gateway)}, ${JSON.stringify([gateway, ...args])}, process.env)`,
          ],
          { stdio: "inherit" },
        );
        const code = yield* Effect.callback<number | null>((resume) => {
          serve.once("exit", (exitCode) => resume(Effect.succeed(exitCode)));
        });
        assert.equal(code, 0);
        assert.equal((yield* fs.readFileString(gatewayPid)).trim(), String(serve.pid));
        assert.equal(yield* fs.readFileString(nodePid), String(serve.pid));
      }).pipe(Effect.scoped),
  );
});
