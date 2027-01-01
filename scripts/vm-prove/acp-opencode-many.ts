/**
 * The part of `vm:prove:acp` for many threads of one provider at once: their real OpenCodes share a login
 * VM, which gives the computer its memory back. It stops when the computer gets short of memory.
 */
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { loginVmId } from "@t3tools/vm-firecracker/runtime";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Schedule from "effect/Schedule";

import { encodeJson, exec } from "../vm-prove.ts";
import {
  AT_LOGIN,
  type OpenCodeProofOptions,
  order,
  scriptedProvider,
  setUpOpenCode,
} from "./opencode-server.ts";
import { check, launchVmThread, openProject, type ProofRun, replyOf, send } from "./turns.ts";

const P = "21 many OpenCodes";
const OPENCODE = ProviderInstanceId.make("acp_opencode");
const MODEL = "scripted/plain";
const THREADS = 16;
const LEAST_AVAILABLE_MIB = 20 * 1024;

/** In the login VM. An agent's `/dev/shm` is its own, so it is read from the agents' processes. */
const LOOK = `awk '/^MemTotal/{print "total", int($2/1024)} /^MemAvailable/{print "available", int($2/1024)} /^Cached/{print "cached", int($2/1024)}' /proc/meminfo
echo tmp $(df -m --output=size /tmp | tail -1)
agents=0; shm=0
for p in /proc/[0-9]*; do
  [ "$(cat $p/comm 2>/dev/null)" = opencode ] || continue
  tr '\\0' ' ' < $p/cmdline | grep -q ' acp' || continue
  agents=$((agents + 1))
  grep -q ' /dev/shm .*size=262144k' $p/mounts && shm=$((shm + 1))
done
echo agents $agents; echo shm $shm`;

export const proveManyOpenCodes = Effect.fn("vmProve.manyOpenCodes")(function* (
  options: OpenCodeProofOptions,
  run: ProofRun,
) {
  const fs = yield* FileSystem.FileSystem;
  const openCode = yield* setUpOpenCode(options, {
    name: "opencode-many",
    instances: {
      [OPENCODE]: {
        before: AT_LOGIN,
        env: {
          OPENCODE_CONFIG_CONTENT: yield* encodeJson({
            model: MODEL,
            ...scriptedProvider("vm-prove", { plain: { name: "Plain" } }),
          }),
        },
      },
    },
    settings: () => ({ defaultModelSelection: { instanceId: OPENCODE, model: MODEL } }),
    projectFiles: {},
  });
  const numbers = (text: string) =>
    Object.fromEntries(
      [...text.matchAll(/^(\w+):?\s+(\d+)/gmu)].map(([, name = "", value]) => [
        name,
        Number(value),
      ]),
    );
  const hostMemory = Effect.map(fs.readFileString("/proc/meminfo"), (text) => {
    const { MemTotal = 0, MemAvailable = 0 } = numbers(text);
    return { total: Math.floor(MemTotal / 1024), available: Math.floor(MemAvailable / 1024) };
  });
  /** What the login VM takes of the computer, and what it says of itself. All in MiB. */
  const measure = Effect.fnUntraced(function* (when: string) {
    const record = yield* openCode.recordOf(loginVmId(OPENCODE));
    const group = yield* exec(
      "systemctl",
      ["--user", "show", "--property=ControlGroup", "--value", record?.unit ?? ""],
      { cwd: openCode.base, env: yield* HostProcess.Environment },
    );
    const { anon = 0, shmem = 0 } = numbers(
      yield* fs.readFileString(`/sys/fs/cgroup${group.stdout.trim()}/memory.stat`),
    );
    const guest = numbers(yield* openCode.atLogin(LOOK));
    const host = yield* hostMemory;
    const loginVm = Math.round((anon + shmem) / 1024 ** 2);
    yield* Console.log(
      `${when}: the computer has ${host.available} MiB available, the login VM takes ${loginVm}; in it: ${yield* encodeJson(guest)}`,
    );
    return { host, loginVm, guest };
  });
  const push = (name: string, ok: boolean, detail: string) =>
    Effect.sync(() => void run.checks.push(check(P, name, ok, detail)));

  const server = yield* openCode.start("opencode-many-server.log");
  const { client, projectId } = yield* openProject(server, openCode.fixtures.project);
  const launch = (text: string) =>
    launchVmThread({ client, projectId }, text, { instanceId: OPENCODE, model: MODEL });

  const proof = Effect.gen(function* () {
    const { threadId } = yield* launch("hi");
    run.probing = true;
    const long = order([
      ["work_shell", { command: "date +%s; sleep 240; date +%s; echo works", timeout: 600_000 }],
    ]);
    const working = yield* Effect.forkScoped(send(client, threadId, long));
    yield* Effect.sleep("5 seconds");
    const before = yield* measure("One thread");

    yield* Console.log(`Starting ${THREADS - 1} more at once...`);
    const others = yield* Effect.forkScoped(
      Effect.all(
        Array.from({ length: THREADS - 1 }, () =>
          launch(order([["work_shell", { command: "date +%s; sleep 45; date +%s; echo works" }]])),
        ),
        { concurrency: "unbounded" },
      ),
    );
    yield* Effect.sleep("40 seconds");
    const during = yield* measure(`${THREADS} threads`);
    const ended = yield* Fiber.join(others);
    yield* Console.log("Waiting two minutes...");
    yield* Effect.sleep("2 minutes");
    const after = yield* measure("Two minutes later");
    const last = yield* Fiber.join(working);

    const turns = [last, ...ended.map(({ projection }) => projection)];
    const times = turns.map((turn) =>
      [...replyOf(turn).matchAll(/(?<!\d)\d{10}(?!\d)/gu)].map(Number),
    );
    const together =
      Math.min(...times.map(([, end = 0]) => end)) -
      Math.max(...times.map(([start = Number.POSITIVE_INFINITY]) => start));
    const good = turns.filter(
      (turn) => turn.runs.at(-1)?.status === "completed" && replyOf(turn).includes("works"),
    );
    yield* push(
      `${THREADS} threads with OpenCode work at once`,
      good.length === THREADS && together > 0 && during.guest.agents === THREADS,
      `${good.length} worked, all at once for ${together} s, with ${during.guest.agents} agents`,
    );
    yield* push(
      "Only the computer's memory limits a login VM, and its folders in memory are small",
      during.guest.total! > 0.9 * during.host.total &&
        during.guest.tmp === 1024 &&
        during.guest.shm === during.guest.agents,
      `${during.guest.total} of ${during.host.total} MiB; /tmp ${during.guest.tmp} MiB; ${during.guest.shm} small /dev/shm`,
    );
    const grown = during.loginVm - before.loginVm;
    yield* push(
      "Agents of threads that are idle end, the working one goes on, and the computer gets the memory back",
      after.guest.agents === 1 && after.loginVm - before.loginVm < grown / 2,
      `${after.guest.agents} agents left; the login VM took ${before.loginVm}, ${during.loginVm}, then ${after.loginVm} MiB`,
    );
  }).pipe(Effect.scoped);
  const short = hostMemory.pipe(
    Effect.repeat({
      schedule: Schedule.spaced("500 millis"),
      until: ({ available }) => available < LEAST_AVAILABLE_MIB,
    }),
    Effect.flatMap(({ available }) =>
      push("The computer keeps enough memory", false, `${available} MiB were left`),
    ),
  );
  yield* Effect.raceFirst(proof, short);
});
