/**
 * Opens a VM thread's `/workspace` in the user's Zed over SSH. Each VM thread gets a loopback
 * address on the server's machine; every connection to it runs `sshd -i` in the guest through the
 * guest agent, so the guest gets no new route to the host. The user's `~/.ssh/config` includes the
 * config written here, which names the app's key and pins the guests' shared host key.
 */
import { type ServerSettings, type ThreadId, ThreadVmEditorError } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { shortHash, VM_GUEST_HOME, VM_GUEST_PROXY_ENV } from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeNet from "node:net";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { VmThreadWorkspace } from "./VmThreadWorkspace.ts";

class VmEditorSetupError extends Schema.TaggedError<VmEditorSetupError>()("VmEditorSetupError", {
  message: Schema.String,
}) {}

const PORT = 2286;
const GUEST_DIRECTORY = `${VM_GUEST_HOME}/.f10-editor-ssh`;
// A taken address (another server's thread with the same hash) moves on to the next one.
const BIND_ATTEMPTS = 8;
// How long Open waits for Zed's first connection to sign in or fail. Past it (a slow start, or
// Zed asking about the host key) Open reports success and stays quiet.
const SIGN_IN_WAIT = "30 seconds";

// The key files go in each time a connection starts: the agent owns the guest's files, and a
// deleted VM's new disk has none.
const INSTALL_KEYS = `set -e
umask 077
mkdir -p "$1"
cat > "$1/host"
printf '%s\\n' "$2" > "$1/authorized_keys"`;

const sshdCommand = [
  "/usr/sbin/sshd",
  "-i",
  "-e",
  "-f",
  "/dev/null",
  ...[
    `HostKey ${GUEST_DIRECTORY}/host`,
    `AuthorizedKeysFile ${GUEST_DIRECTORY}/authorized_keys`,
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "AllowAgentForwarding no",
    "X11Forwarding no",
    "PrintMotd no",
    "PrintLastLog no",
    // Logs each key a client offers and the VM refuses, which Open shows when Zed can't sign in.
    "LogLevel VERBOSE",
    "Subsystem sftp internal-sftp",
    // The agent's way out, so the editor's language servers reach allowlisted hosts too.
    `SetEnv ${Object.entries({ ...VM_GUEST_PROXY_ENV, LANG: "C.UTF-8" })
      .map(([name, value]) => `${name}=${value}`)
      .join(" ")}`,
  ].flatMap((option) => ["-o", option]),
];

/** `127.<o>.*.*` is this server's: its config's `Host` pattern names no other server's VMs. */
const serverOctet = (baseDir: string) =>
  64 + (Number.parseInt(shortHash(baseDir).slice(0, 8), 16) % 62);

const threadAddress = (octet: number, threadId: ThreadId, attempt: number) => {
  const hash = (Number.parseInt(shortHash(threadId).slice(0, 8), 16) + attempt) >>> 0;
  return `127.${octet}.${(hash >>> 8) & 0xff}.${1 + ((hash & 0xff) % 254)}`;
};

// ssh expands `%` tokens in these options.
const sshPath = (path: string) => `"${path.replaceAll("%", "%%")}"`;

/** `ED25519 SHA256:…`, as sshd and `ssh-keygen -l` print it. */
const keyFingerprint = Effect.fn("VmEditorAccess.keyFingerprint")(function* (publicKey: string) {
  const digest = yield* Digest.Digest;
  const blob = Buffer.from(publicKey.split(" ")[1] ?? "", "base64");
  const hash = Buffer.from(yield* digest.digest(Digest.sha256, blob)).toString("base64");
  return `ED25519 SHA256:${hash.replace(/=+$/, "")}`;
});
const REFUSED_KEY = /^Failed publickey for \S+ from .* ssh2: (\S+ \S+)/;

const editorUrl = (address: string) => `zed://ssh/agent@${address}:${PORT}/workspace`;

export class VmEditorAccess extends Context.Reference<{
  /** The file `~/.ssh/config` includes; undefined where VM threads can't run. */
  readonly sshConfigPath: string | undefined;
  /** Opens the thread's VM in Zed, starting the VM and its address as needed. */
  readonly open: (threadId: ThreadId) => Effect.Effect<void, ThreadVmEditorError>;
}>("t3/vm/VmEditorAccess", {
  // Fails closed, like the runtime: a server or harness without it opens nothing.
  defaultValue: () => ({
    sshConfigPath: undefined,
    open: (threadId) => Effect.fail(new ThreadVmEditorError({ threadId, reason: "disabled" })),
  }),
}) {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const workspace = yield* VmThreadWorkspace;
  const launcher = yield* ExternalLauncher.ExternalLauncher;
  const linux = (yield* HostProcess.Platform) === "linux";

  const directory = path.join(baseDir, "vm", "editor-ssh");
  const files = {
    client: path.join(directory, "client"),
    host: path.join(directory, "host"),
    knownHosts: path.join(directory, "known_hosts"),
    config: path.join(directory, "config"),
  };
  const octet = serverOctet(baseDir);
  const alias = `f10-vm-${octet}`;

  const keygen = (file: string) =>
    spawner
      .exitCode(
        ChildProcess.make(
          "ssh-keygen",
          ["-q", "-t", "ed25519", "-N", "", "-C", alias, "-f", file],
          {
            stdin: "ignore",
          },
        ),
      )
      .pipe(
        Effect.flatMap((code) =>
          code === 0
            ? Effect.void
            : Effect.fail(new VmEditorSetupError({ message: `ssh-keygen exited with ${code}` })),
        ),
      );

  const prepareKeys = Effect.gen(function* () {
    if (directory.includes('"')) {
      return yield* new VmEditorSetupError({
        message: `its folder ${directory} has a double quote in its path`,
      });
    }
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    for (const file of [files.client, files.host]) {
      if (!(yield* fs.exists(file))) yield* keygen(file);
    }
    const hostPublic = (yield* fs.readFileString(`${files.host}.pub`)).trim().split(" ");
    yield* writeFileStringAtomically({
      filePath: files.knownHosts,
      contents: `${alias} ${hostPublic[0]} ${hostPublic[1]}\n`,
    });
    yield* writeFileStringAtomically({
      filePath: files.config,
      contents: [
        "# Written by F10 Code so Zed can open VM threads; it rewrites this file.",
        `Host 127.${octet}.*.*`,
        `  HostKeyAlias ${alias}`,
        "  User agent",
        `  Port ${PORT}`,
        `  IdentityFile ${sshPath(files.client)}`,
        "  IdentitiesOnly yes",
        "  IdentityAgent none",
        "  ForwardAgent no",
        "  ForwardX11 no",
        "  StrictHostKeyChecking yes",
        `  UserKnownHostsFile ${sshPath(files.knownHosts)}`,
        "  ServerAliveInterval 15",
        "",
      ].join("\n"),
    });
    return {
      hostKey: yield* fs.readFile(files.host),
      clientPublic: (yield* fs.readFileString(`${files.client}.pub`)).trim(),
    };
  }).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path));
  // Kept once made; a failure is tried again on the next open.
  let prepared: Effect.Effect<Effect.Success<typeof prepareKeys>> | undefined;
  const keys = Effect.suspend(
    () =>
      prepared ??
      prepareKeys.pipe(Effect.tap((made) => Effect.sync(() => (prepared = Effect.succeed(made))))),
  );

  const enabled = settings.getSettings.pipe(
    Effect.map((current: ServerSettings) => current.vm.editorSsh),
    Effect.orElseSucceed(() => false),
  );
  const vmThread = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(
      Effect.map((thread) => (thread?.isolation === "vm" ? thread : null)),
      Effect.orElseSucceed(() => null),
    );

  // An Open waiting for its thread's next connection to sign in.
  const signIns = new Map<ThreadId, Deferred.Deferred<void, ThreadVmEditorError>>();
  const settleSignIn = (threadId: ThreadId, error?: ThreadVmEditorError) =>
    Effect.suspend(() => {
      const waiting = signIns.get(threadId);
      if (waiting === undefined) return Effect.void;
      signIns.delete(threadId);
      return error === undefined
        ? Deferred.succeed(waiting, undefined)
        : Deferred.fail(waiting, error);
    });

  const serve = Effect.fn("VmEditorAccess.serve")(
    function* (threadId: ThreadId, socket: NodeNet.Socket) {
      const thread = yield* vmThread(threadId);
      if (thread === null || !(yield* enabled)) return;
      let signedIn = false;
      const refusedKeys: string[] = [];
      const { hostKey, clientPublic } = yield* keys;
      const vm = yield* workspace.prepare({ threadId, branch: thread.branch });
      const installed = yield* vm.exec({
        command: ["/bin/sh", "-c", INSTALL_KEYS, "sh", GUEST_DIRECTORY, clientPublic],
        stdin: hostKey,
        cwd: VM_GUEST_HOME,
      });
      if (installed.exitCode !== 0) {
        return yield* new VmEditorSetupError({ message: installed.stderr.trim() });
      }
      // Its lease keeps the VM running while the editor is connected.
      const sshd = yield* vm.spawn({ command: sshdCommand, cwd: VM_GUEST_HOME });
      const log = yield* sshd.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const refused = REFUSED_KEY.exec(line)?.[1];
          if (refused !== undefined && !refusedKeys.includes(refused)) refusedKeys.push(refused);
          if (!line.startsWith("Accepted publickey "))
            return Effect.logDebug("VM editor sshd", { threadId, line });
          signedIn = true;
          return settleSignIn(threadId);
        }),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* Stream.fromAsyncIterable(socket, (cause) => cause).pipe(
        Stream.map((chunk) => new Uint8Array(chunk as Buffer)),
        Stream.run(sshd.stdin),
        Effect.ignore,
        Effect.forkScoped,
      );
      yield* sshd.stdout.pipe(
        Stream.runForEach((chunk) =>
          Effect.callback<void, Error>((resume) => {
            socket.write(chunk, (error) => resume(error ? Effect.fail(error) : Effect.void));
          }),
        ),
        Effect.ignore,
      );
      if (!signedIn) {
        // sshd logs a refused key just before it exits, so read its log to the end first.
        yield* Fiber.join(log).pipe(Effect.timeoutOption("2 seconds"));
        // Without F10 Code's ssh config, ssh offers the user's own keys or refuses the host key.
        yield* settleSignIn(
          threadId,
          new ThreadVmEditorError({
            threadId,
            reason: "sign-in",
            refusedKeys,
            appKey: yield* keyFingerprint(clientPublic),
          }),
        );
      }
    },
    Effect.scoped,
    (effect, threadId) =>
      effect.pipe(
        Effect.catchCause((cause) => {
          const error = Cause.squash(cause);
          return Effect.logWarning("A VM editor connection failed", { threadId, cause }).pipe(
            Effect.andThen(
              settleSignIn(
                threadId,
                new ThreadVmEditorError({
                  threadId,
                  reason: "failed",
                  detail: error instanceof Error ? error.message : String(error),
                }),
              ),
            ),
          );
        }),
      ),
  );

  const connections = yield* Queue.unbounded<{ threadId: ThreadId; socket: NodeNet.Socket }>();
  const listeners = new Map<
    ThreadId,
    { readonly address: string; readonly server: NodeNet.Server }
  >();
  const sockets = new Set<NodeNet.Socket>();

  yield* Queue.take(connections).pipe(
    Effect.flatMap(({ threadId, socket }) =>
      serve(threadId, socket).pipe(
        Effect.ensuring(Effect.sync(() => socket.destroy())),
        Effect.forkScoped,
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const closeAll = Effect.sync(() => {
    for (const { server } of listeners.values()) server.close();
    listeners.clear();
    for (const socket of sockets) socket.destroy();
  });
  yield* Effect.addFinalizer(() => closeAll);
  // Turning the setting off ends every connection at once, not only new ones.
  yield* (yield* settings.subscribeChanges).pipe(
    Stream.runForEach((current) => (current.vm.editorSsh ? Effect.void : closeAll)),
    Effect.forkScoped,
  );

  const bind = (threadId: ThreadId, address: string) =>
    Effect.callback<NodeNet.Server, VmEditorSetupError>((resume) => {
      const server = NodeNet.createServer(
        { allowHalfOpen: true, pauseOnConnect: false },
        (socket) => {
          sockets.add(socket);
          socket.on("error", () => {});
          socket.once("close", () => sockets.delete(socket));
          Queue.offerUnsafe(connections, { threadId, socket });
        },
      );
      server.once("error", (error) =>
        resume(Effect.fail(new VmEditorSetupError({ message: error.message }))),
      );
      server.listen(PORT, address, () => resume(Effect.succeed(server)));
    });

  const listen = Effect.fn("VmEditorAccess.listen")(function* (threadId: ThreadId) {
    const existing = listeners.get(threadId);
    if (existing !== undefined) return existing.address;
    const taken = new Set(Array.from(listeners.values(), (listener) => listener.address));
    let lastError = new VmEditorSetupError({ message: "no free loopback address" });
    for (let attempt = 0; attempt < BIND_ATTEMPTS; attempt++) {
      const address = threadAddress(octet, threadId, attempt);
      if (taken.has(address)) continue;
      const bound = yield* bind(threadId, address).pipe(Effect.result);
      if (bound._tag === "Success") {
        listeners.set(threadId, { address, server: bound.success });
        return address;
      }
      lastError = bound.failure;
    }
    return yield* lastError;
  });

  const open = Effect.fn("VmEditorAccess.open")(function* (threadId: ThreadId) {
    const failed = (cause: unknown) =>
      new ThreadVmEditorError({
        threadId,
        reason: "failed",
        detail: cause instanceof Error ? cause.message : String(cause),
      });
    if (!linux || !(yield* enabled)) {
      return yield* new ThreadVmEditorError({ threadId, reason: "disabled" });
    }
    const thread = yield* vmThread(threadId);
    if (thread === null) return yield* new ThreadVmEditorError({ threadId, reason: "not-vm" });
    yield* keys.pipe(Effect.mapError(failed));
    // Started here, so a VM that can't start says so instead of the editor's retries.
    yield* workspace.prepare({ threadId, branch: thread.branch }).pipe(Effect.mapError(failed));
    const address = yield* listen(threadId).pipe(Effect.mapError(failed));
    const signIn = yield* Deferred.make<void, ThreadVmEditorError>();
    signIns.set(threadId, signIn);
    yield* launcher.launchBrowser(editorUrl(address)).pipe(Effect.mapError(failed));
    yield* Deferred.await(signIn).pipe(
      Effect.timeoutOption(SIGN_IN_WAIT),
      Effect.ensuring(
        Effect.sync(() => {
          if (signIns.get(threadId) === signIn) signIns.delete(threadId);
        }),
      ),
    );
  });

  return { sshConfigPath: linux ? files.config : undefined, open };
});

export const layer = Layer.effect(VmEditorAccess, make);
