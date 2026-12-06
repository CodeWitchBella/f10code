/**
 * The v1 host→guest transport: OpenSSH to the guest's sshd, reached through
 * Firecracker's vsock socket with its `CONNECT <port>` handshake. Callers of
 * `VmRuntime` never see any of this, so a dedicated guest agent can replace it.
 */

import { VM_GUEST_HOME, VM_GUEST_WORKSPACE } from "./VmRuntime.ts";

const GUEST_SSH_PORT = 22;

const GUEST_BASE_ENV: Readonly<Record<string, string>> = {
  HOME: VM_GUEST_HOME,
  USER: "agent",
  LOGNAME: "agent",
  SHELL: "/bin/bash",
  PATH: "/usr/local/bin:/usr/bin:/bin",
  LANG: "C.UTF-8",
};

/** Precedes the guest command's own stderr so the host can signal its whole session later. */
export const SESSION_MARKER = "t3-vm-session ";

export interface SshTarget {
  readonly identityFile: string;
  readonly knownHostsFile: string;
  /** Firecracker's host-side vsock socket for this VM. */
  readonly vsockPath: string;
  /** Runs the handshake; the server's own Node (or Electron as Node). */
  readonly nodePath: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Written without `%`, which ssh would expand as a token, and without single quotes.
const VSOCK_HANDSHAKE_SCRIPT = [
  'const net = require("node:net");',
  "const [path, port] = process.argv.slice(1);",
  'const socket = net.createConnection(path, () => socket.write("CONNECT " + port + "\\n"));',
  "let pending = Buffer.alloc(0);",
  "const onHandshake = (chunk) => {",
  "  pending = Buffer.concat([pending, chunk]);",
  "  const end = pending.indexOf(10);",
  "  if (end < 0) return;",
  "  const line = pending.subarray(0, end).toString();",
  '  if (!line.startsWith("OK ")) { process.stderr.write("vsock: refused\\n"); process.exit(1); }',
  '  socket.off("data", onHandshake);',
  "  if (end + 1 < pending.length) process.stdout.write(pending.subarray(end + 1));",
  "  socket.pipe(process.stdout);",
  "  process.stdin.pipe(socket);",
  "};",
  'socket.on("data", onHandshake);',
  'socket.on("error", (error) => { process.stderr.write("vsock: " + error.code + "\\n"); process.exit(1); });',
  'socket.on("close", () => process.exit(0));',
].join(" ");

function proxyCommand(target: Pick<SshTarget, "nodePath" | "vsockPath">): string {
  return [
    shellQuote(target.nodePath),
    "-e",
    shellQuote(VSOCK_HANDSHAKE_SCRIPT),
    shellQuote(target.vsockPath),
    String(GUEST_SSH_PORT),
  ]
    .join(" ")
    .replaceAll("%", "%%");
}

/**
 * Everything up to the destination. `-F none` keeps the user's ssh config (and its
 * forwards, agent and ProxyJump) out; the host key is pinned per VM.
 */
export function sshArguments(target: SshTarget, options: { readonly tty: boolean }): string[] {
  const settings = [
    "BatchMode=yes",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    `IdentityFile=${target.identityFile}`,
    `UserKnownHostsFile=${target.knownHostsFile}`,
    "GlobalKnownHostsFile=/dev/null",
    "StrictHostKeyChecking=yes",
    "HostKeyAlias=t3-vm",
    "CheckHostIP=no",
    "UpdateHostKeys=no",
    "ForwardAgent=no",
    "ForwardX11=no",
    "ClearAllForwardings=yes",
    "PermitLocalCommand=no",
    "ControlMaster=no",
    "ControlPath=none",
    "EscapeChar=none",
    "LogLevel=ERROR",
    `ProxyCommand=${proxyCommand(target)}`,
  ];
  return [
    "-F",
    "none",
    ...settings.flatMap((setting) => ["-o", setting]),
    options.tty ? "-tt" : "-T",
    "agent@t3-vm",
  ];
}

/** ssh passes its environment to the ProxyCommand, which runs under `$SHELL`. */
export function sshEnvironment(): Record<string, string> {
  return { PATH: "/usr/bin:/bin", SHELL: "/bin/sh", ELECTRON_RUN_AS_NODE: "1" };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * The remote command string sshd hands to the guest shell. The guest command gets
 * exactly the base guest environment plus `env`: sshd accepts no client env.
 */
export function guestCommandLine(input: {
  readonly command: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly cwd?: string | undefined;
  readonly reportSession: boolean;
}): string {
  if (input.command.length === 0) throw new Error("A guest command needs a program.");
  const env = { ...GUEST_BASE_ENV, ...input.env };
  const assignments = Object.entries(env).map(([name, value]) => {
    if (!ENV_NAME.test(name)) throw new Error("Guest environment names must be shell names.");
    return shellQuote(`${name}=${value}`);
  });
  return [
    `cd -- ${shellQuote(input.cwd ?? VM_GUEST_WORKSPACE)}`,
    ...(input.reportSession ? [`printf '${SESSION_MARKER}%s\\n' "$$" >&2`] : []),
    ["exec env -i", ...assignments, ...input.command.map(shellQuote)].join(" "),
  ].join(" && ");
}

/** Signals every process in guest commands' sessions (sshd makes each command its leader). */
export function signalSessionCommand(
  sessionIds: ReadonlyArray<number>,
  signal: string,
): ReadonlyArray<string> {
  return ["pkill", "--signal", signal.replace(/^SIG/u, ""), "--session", sessionIds.join(",")];
}
