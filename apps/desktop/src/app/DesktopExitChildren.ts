// oxlint-disable effecttsgo/node-builtin-import -- Runs synchronously in the process "exit" event, where nothing async completes.
import * as NodeFS from "node:fs";

// Matches the backend's quit budget: SIGTERM, 5 s grace, SIGKILL, 1 s wait.
const TERMINATE_GRACE_MS = 5_000;
// Matches GATEWAY_TERMINATE_GRACE: f10-gateway may be waiting for Node to save VMs.
const GATEWAY_GRACE_MS = 22_000;
const KILL_WAIT_MS = 1_000;

const readProc = (path: string): string | undefined => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

// Chromium launches helpers from its own threads, so each thread's children file is read.
const childPids = (pid: number): ReadonlyArray<number> => {
  let tasks: ReadonlyArray<string>;
  try {
    tasks = NodeFS.readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  return tasks.flatMap((task) =>
    (readProc(`/proc/${pid}/task/${task}/children`) ?? "")
      .split(" ")
      .filter((value) => value.trim() !== "")
      .map(Number),
  );
};

// A zygote rewrites its argv into one space-separated title.
const isZygote = (pid: number): boolean =>
  (readProc(`/proc/${pid}/cmdline`) ?? "")
    .replaceAll("\0", " ")
    .split(" ")
    .includes("--type=zygote");

const isGateway = (pid: number): boolean => readProc(`/proc/${pid}/comm`)?.trim() === "f10-gateway";

// A zombie has already released its memory mappings.
const isRunning = (pid: number): boolean => {
  const stat = readProc(`/proc/${pid}/stat`);
  if (stat === undefined) return false;
  const state = stat.charAt(stat.lastIndexOf(")") + 2);
  return state !== "Z" && state !== "X";
};

const signal = (pids: ReadonlyArray<number>, name: NodeJS.Signals) => {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {}
  }
};

const waitUntilStopped = (pids: ReadonlyArray<number>, maxMs: number): ReadonlyArray<number> => {
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let running = pids.filter(isRunning);
  for (let waited = 0; waited < maxMs && running.length > 0; waited += 10) {
    Atomics.wait(tick, 0, 0, 10);
    running = running.filter(isRunning);
  }
  return running;
};

/**
 * Stops the children while main holds an AppImage mounted; without it they die with SIGBUS. Linux
 * only. A repeated SIGTERM makes the gateway give up saving VMs, so only a `forced` quit sends it;
 * SIGHUP just asks it to stop. Returns the pids that needed SIGKILL.
 */
export const stopChildProcessesBeforeExit = (
  pid: number,
  options: { readonly forced: boolean },
): ReadonlyArray<number> => {
  const startedAt = performance.now();
  const children = childPids(pid);
  const gateways = children.filter(isGateway);
  const others = children.filter((child) => !gateways.includes(child));
  signal(others, "SIGTERM");
  signal(gateways, options.forced ? "SIGTERM" : "SIGHUP");
  const stuck = waitUntilStopped(others, TERMINATE_GRACE_MS);
  signal(stuck, "SIGKILL");
  const waited = performance.now() - startedAt;
  const stuckGateways = waitUntilStopped(gateways, GATEWAY_GRACE_MS - waited);
  signal(stuckGateways, "SIGKILL");
  const survivors = [...stuck, ...stuckGateways];
  waitUntilStopped(survivors, KILL_WAIT_MS);
  return survivors;
};

/**
 * Chromium's zygotes exit only after main does, so on an AppImage they outlive the mount even on
 * an orderly quit. Kills them while main still holds the image mounted. Linux only (/proc).
 */
export const stopZygotesBeforeExit = (pid: number): void => {
  const zygotes = childPids(pid).filter(isZygote);
  signal(zygotes, "SIGKILL");
  waitUntilStopped(zygotes, KILL_WAIT_MS);
};
