/** Which ports a VM's processes listen on, read from outside without keeping the VM awake. */
import type { VmId } from "@t3tools/contracts/vm";
import * as Effect from "effect/Effect";

import { VM_GUEST_FORWARDER_PORTS, VmRuntime } from "./VmRuntime.ts";

export interface VmGuestServer {
  readonly port: number;
  /** The program's file name, where the guest user may read it. */
  readonly processName: string | null;
}

/** The guest decides how many there are; a list for people needs no more. */
const MAX_SERVERS = 50;
const MAX_PROCESS_NAME = 64;

const TCP_LISTEN = "0A";
const ANY_OR_LOOPBACK = new Set([
  "00000000",
  "0100007F",
  "0".repeat(32),
  `${"0".repeat(24)}01000000`,
]);

interface GuestListener {
  readonly port: number;
  readonly inode: string;
}

/** The listeners in `/proc/net/tcp` and `tcp6` that the guest's loopback reaches. */
export const parseGuestListeners = (tables: string): ReadonlyArray<GuestListener> => {
  const listeners = new Map<number, string>();
  for (const line of tables.split("\n")) {
    const fields = line.trim().split(/\s+/u);
    const local = /^([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})$/u.exec(fields[1] ?? "");
    const inode = fields[9] ?? "";
    if (local === null || fields[3] !== TCP_LISTEN || !/^\d{1,20}$/u.test(inode)) continue;
    const port = Number.parseInt(local[2]!, 16);
    if (port === 0 || VM_GUEST_FORWARDER_PORTS.has(port) || !ANY_OR_LOOPBACK.has(local[1]!)) {
      continue;
    }
    if (!listeners.has(port)) listeners.set(port, inode);
  }
  return [...listeners]
    .map(([port, inode]) => ({ port, inode }))
    .toSorted((left, right) => left.port - right.port)
    .slice(0, MAX_SERVERS);
};

// A browser that a tool drives listens only for DevTools, which is no page to open.
const PROCESSES_OF_SOCKETS = `cd /proc || exit 1
find [0-9]*/fd -maxdepth 1 -lname 'socket:*' -printf '%h %l\\n' 2>/dev/null |
while read -r directory link; do
  case " $* " in *" $link "*) ;; *) continue ;; esac
  pid=\${directory%/fd}
  kind=server
  tr '\\0' '\\n' < "$pid/cmdline" 2>/dev/null | grep -q -- '^--remote-debugging-port=' && kind=devtools
  program=$(readlink "$pid/exe")
  printf '%s %s %s\\n' "$link" "$kind" "\${program##*/}"
done
true`;

interface GuestProcess {
  readonly name: string | null;
  readonly devtools: boolean;
}

const parseProcesses = (text: string) => {
  const processes = new Map<string, GuestProcess>();
  for (const line of text.split("\n")) {
    const fields = /^socket:\[(\d+)\] (server|devtools) (.*)$/u.exec(line);
    if (fields === null) continue;
    const name = fields[3]!
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "")
      .slice(0, MAX_PROCESS_NAME);
    processes.set(fields[1]!, { name: name.trim() || null, devtools: fields[2] === "devtools" });
  }
  return processes;
};

/**
 * Reads the servers of one VM, undefined when it doesn't run. Each reader remembers the processes
 * it asked for, so a read without news is a look at two files.
 */
export const makeGuestServerReader = Effect.fnUntraced(function* (vmId: VmId) {
  const runtime = yield* VmRuntime;
  let known = new Map<string, GuestProcess>();
  return Effect.gen(function* () {
    const tables = yield* runtime.peek(vmId, {
      command: ["/usr/bin/cat", "/proc/net/tcp", "/proc/net/tcp6"],
      cwd: "/",
    });
    if (tables === undefined) return undefined;
    const listeners = parseGuestListeners(tables);
    const unknown = listeners.filter(({ inode }) => !known.has(inode));
    if (unknown.length > 0) {
      const text = yield* runtime.peek(vmId, {
        command: [
          "/bin/bash",
          "-c",
          PROCESSES_OF_SOCKETS,
          "bash",
          ...unknown.map(({ inode }) => `socket:[${inode}]`),
        ],
        cwd: "/",
      });
      const found = parseProcesses(text ?? "");
      known = new Map(
        listeners.map(({ inode }) => [
          inode,
          found.get(inode) ?? known.get(inode) ?? { name: null, devtools: false },
        ]),
      );
    }
    return listeners.flatMap(({ port, inode }): ReadonlyArray<VmGuestServer> => {
      const process = known.get(inode);
      return process?.devtools === true ? [] : [{ port, processName: process?.name ?? null }];
    });
  });
});
