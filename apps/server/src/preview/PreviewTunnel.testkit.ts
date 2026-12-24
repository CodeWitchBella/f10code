// oxlint-disable-next-line effecttsgo/node-builtin-import -- A plain subprocess that only listens, to own a port this process doesn't.
import * as NodeChildProcess from "node:child_process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";

/** Where the tunnel can tell which ports this process listens on. */
export const onLinux = HostProcess.Platform.defaultValue() === "linux";

/**
 * A port another process listens on (an echo server): not this server's, so a tunnel may reach it.
 * `closed` resolves once a connection to it closes.
 */
export const childListener = Effect.acquireRelease(
  Effect.callback<{ readonly port: number; readonly child: NodeChildProcess.ChildProcess }>(
    (resume) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [
          "-e",
          "require('node:net').createServer((s) => { s.pipe(s); s.on('close', () => console.log('closed')) }).listen(0, '127.0.0.1', function () { console.log(this.address().port) })",
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      child.stdout.once("data", (data) =>
        resume(Effect.succeed({ port: Number(String(data).trim()), child })),
      );
    },
  ),
  ({ child }) => Effect.sync(() => child.kill("SIGKILL")),
).pipe(
  Effect.map(({ port, child }) => ({
    port,
    closed: new Promise<void>((resolve) =>
      child.stdout?.on("data", (data) => String(data).includes("closed") && resolve()),
    ),
  })),
);
