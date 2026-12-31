// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Runs beside the program, before any of its services.
import * as NodeFS from "node:fs";

/** The processes above this one. When one of them ends, the list changes. */
const parents = () => {
  const found: Array<number> = [];
  try {
    for (let pid = process.ppid; pid > 1;) {
      found.push(pid);
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    }
  } catch {
    // It ended just now.
  }
  return found.join();
};

/**
 * Ends this process as SIGTERM does, so that it cleans up, when its terminal closes or a process
 * above it ends: `vp` passes no signal on, and SIGKILL can't be passed on.
 */
export const endWithParents = () => {
  const end = () => {
    clearInterval(watch);
    process.kill(process.pid, "SIGTERM");
  };
  const started = parents();
  const watch = setInterval(() => {
    if (parents() !== started) end();
  }, 1_000).unref();
  process.on("SIGHUP", end);
  // Nobody reads its output any more, which must not end it before it cleaned up.
  for (const output of [process.stdout, process.stderr]) output.on("error", () => {});
};
