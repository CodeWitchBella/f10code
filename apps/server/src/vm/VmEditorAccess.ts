/**
 * Opens a VM thread's folder in the user's Zed over SSH. Each VM thread gets a loopback
 * address on the server's machine; every connection to it runs `sshd -i` in the guest through the
 * guest agent, so the guest gets no new route to the host. Zed signs in with the user's own keys:
 * the guest accepts the ones the user confirmed after Zed first offered them.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerSettings } from "@t3tools/contracts/settings";
import {
  type VmEditorSshKey,
  ThreadVmEditorError,
  type VmId,
  vmThreadFolder,
} from "@t3tools/contracts/vm";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  shortHash,
  VM_GUEST_HOME,
  vmGuestProxyEnv,
  VmRuntime,
} from "@t3tools/vm-firecracker/runtime";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeNet from "node:net";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SourceControlDiscovery from "../sourceControl/SourceControlDiscovery.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import { SandboxMode } from "../sandboxMode.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { type VmThreadPlace, vmThreadPlace, VmThreadWorkspace } from "./VmThreadWorkspace.ts";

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
printf '%s' "$2" > "$1/authorized_keys"`;

const VM_GUEST_USER = "agent";
const OFFERED_KEY_TAG = "f10-offered-key";
const OFFERED_KEY = new RegExp(`^${OFFERED_KEY_TAG} (\\S+ \\S+)$`);
const ACCEPTED_FINGERPRINT = /^Accepted publickey .*? (SHA256:[A-Za-z0-9+/]+)/;

const sshdCommand = (threadId: ThreadId, vmId: VmId) => [
  "/usr/sbin/sshd",
  "-i",
  "-e",
  "-f",
  "/dev/null",
  ...[
    `HostKey ${GUEST_DIRECTORY}/host`,
    "AuthorizedKeysFile none",
    // sshd runs as the guest user, so it can't check passwords, and its keys command must be
    // root-owned: /bin/sh reports each key ssh offers, which Open asks the user about, and
    // answers with the confirmed ones.
    `AuthorizedKeysCommand /bin/sh -c 'echo ${OFFERED_KEY_TAG} $1 $2 >&2; cat $3 2>/dev/null' sh %t %k ${GUEST_DIRECTORY}/authorized_keys`,
    `AuthorizedKeysCommandUser ${VM_GUEST_USER}`,
    "PasswordAuthentication no",
    "KbdInteractiveAuthentication no",
    "AllowAgentForwarding no",
    "X11Forwarding no",
    "PrintMotd no",
    "PrintLastLog no",
    "Subsystem sftp internal-sftp",
    // The agent's way out, so the editor's language servers reach allowlisted hosts too.
    `SetEnv ${Object.entries({ ...vmGuestProxyEnv(threadId, vmId), LANG: "C.UTF-8" })
      .map(([name, value]) => `${name}=${value}`)
      .join(" ")}`,
  ].flatMap((option) => ["-o", option]),
];

/** `127.<o>.*.*` is this server's, so two servers' threads don't share an address. */
const serverOctet = (baseDir: string) =>
  64 + (Number.parseInt(shortHash(baseDir).slice(0, 8), 16) % 62);

const threadAddress = (octet: number, threadId: ThreadId, attempt: number) => {
  const hash = (Number.parseInt(shortHash(threadId).slice(0, 8), 16) + attempt) >>> 0;
  return `127.${octet}.${(hash >>> 8) & 0xff}.${1 + ((hash & 0xff) % 254)}`;
};

/** `SHA256:…`, as `ssh-keygen -l` prints it. */
const keyFingerprint = Effect.fn("VmEditorAccess.keyFingerprint")(function* (publicKey: string) {
  const digest = yield* Digest.Digest;
  const blob = Buffer.from(publicKey.split(" ")[1] ?? "", "base64");
  const hash = Buffer.from(yield* digest.digest(Digest.sha256, blob)).toString("base64");
  return `SHA256:${hash.replace(/=+$/, "")}`;
});

const isThreadVmEditorError = Schema.is(ThreadVmEditorError);

const editorUrl = (address: string, folder: string) =>
  `zed://ssh/${VM_GUEST_USER}@${address}:${PORT}${folder}`;

export class VmEditorAccess extends Context.Reference<{
  /** Whether this server can open VM threads in Zed at all (Linux only, outside any fence). */
  readonly available: boolean;
  /** Opens the thread's VM in Zed, starting the VM and its address as needed. */
  readonly open: (
    threadId: ThreadId,
  ) => Effect.Effect<void, ThreadVmEditorError, SourceControlDiscovery.SourceControlDiscovery>;
}>("t3/vm/VmEditorAccess", {
  // Fails closed, like the runtime: a server or harness without it opens nothing.
  defaultValue: () => ({
    available: false,
    open: (threadId) => Effect.fail(new ThreadVmEditorError({ threadId, reason: "disabled" })),
  }),
}) {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { baseDir, gatewayFd } = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const workspace = yield* VmThreadWorkspace;
  const runtime = yield* VmRuntime;
  /** Without the agents' history too: here the user can free what its return needs. */
  const prepare = (place: VmThreadPlace) =>
    workspace
      .prepare(place)
      .pipe(Effect.catchTags({ VmThreadTranscriptsError: () => runtime.ensure(place.vmId) }));
  const launcher = yield* ExternalLauncher.ExternalLauncher;
  const linux = (yield* HostProcess.Platform) === "linux";
  // Zed's SSH entry needs a fixed port, and the Flatpak fence lets the server bind only port 0.
  const sandboxMode = yield* SandboxMode;
  // A packaged gateway fences the server into its own network namespace, whose loopback the
  // host's Zed can't reach. A development one runs it unfenced.
  const fenced = ServerConfig.packaged && gatewayFd !== undefined;

  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;

  const directory = path.join(baseDir, "vm", "editor-ssh");
  const hostKeyFile = path.join(directory, "host");
  const octet = serverOctet(baseDir);

  const prepareHostKey = Effect.gen(function* () {
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if (!(yield* fs.exists(hostKeyFile))) {
      const code = yield* spawner.exitCode(
        ChildProcess.make(
          "ssh-keygen",
          ["-q", "-t", "ed25519", "-N", "", "-C", "f10-vm", "-f", hostKeyFile],
          { stdin: "ignore" },
        ),
      );
      if (code !== 0) {
        return yield* new VmEditorSetupError({ message: `ssh-keygen exited with ${code}` });
      }
    }
    return yield* fs.readFile(hostKeyFile);
  });
  // Kept once made; a failure is tried again on the next open.
  let prepared: Effect.Effect<Uint8Array> | undefined;
  const hostKey = Effect.suspend(
    () =>
      prepared ??
      prepareHostKey.pipe(
        Effect.tap((made) => Effect.sync(() => (prepared = Effect.succeed(made)))),
      ),
  );

  /** The user's GitHub accounts on github.com, from Source control's sign-ins. */
  const githubAccounts = SourceControlDiscovery.SourceControlDiscovery.use(
    (discovery) => discovery.discover,
  ).pipe(
    Effect.map((result) => [
      ...new Set(
        result.sourceControlProviders
          .filter((provider) => provider.kind === "github")
          .flatMap((provider) =>
            provider.auth.accounts !== undefined
              ? provider.auth.accounts
                  .filter((entry) => entry.host === "github.com")
                  .map((entry) => entry.account)
              : Option.getOrElse(provider.auth.host, () => "github.com") === "github.com"
                ? Option.toArray(provider.auth.account)
                : [],
          ),
      ),
    ]),
  );
  /** Keys GitHub publishes for an account, as `type base64`; none when it can't be reached. */
  const githubKeys = (account: string) =>
    http.get(`https://github.com/${encodeURIComponent(account)}.keys`).pipe(
      Effect.flatMap((response) => (response.status === 200 ? response.text : Effect.succeed(""))),
      Effect.map((text) =>
        text
          .split("\n")
          .map((line) => line.trim().split(" ").slice(0, 2).join(" "))
          .filter((line) => line !== ""),
      ),
      Effect.timeoutOption("5 seconds"),
      Effect.map(Option.getOrElse((): ReadonlyArray<string> => [])),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  const describeOfferedKeys = Effect.fn("VmEditorAccess.describeOfferedKeys")(function* (
    offered: ReadonlyArray<string>,
  ) {
    const accounts = yield* githubAccounts;
    const listed = yield* Effect.forEach(
      accounts,
      (account) => githubKeys(account).pipe(Effect.map((keys) => ({ account, keys }))),
      { concurrency: "unbounded" },
    );
    return yield* Effect.forEach(offered, (publicKey) =>
      keyFingerprint(publicKey).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.map((fingerprint) => {
          const githubAccount = listed.find((entry) => entry.keys.includes(publicKey))?.account;
          return { publicKey, fingerprint, ...(githubAccount ? { githubAccount } : {}) };
        }),
      ),
    );
  });

  const confirmedKeys = settings.getSettings.pipe(
    Effect.map((current: ServerSettings) => current.vm.editorSshKeys),
    Effect.orElseSucceed((): ReadonlyArray<VmEditorSshKey> => []),
  );
  const vmThread = (threadId: ThreadId) =>
    projections.getThreadShell(threadId).pipe(
      Effect.map((thread) => (thread?.isolation === "vm" ? thread : null)),
      Effect.orElseSucceed(() => null),
    );

  // An Open waiting for its thread's next connection to sign in.
  // Its value is the keys the VM refused, or null once one signed in.
  const signIns = new Map<
    ThreadId,
    Deferred.Deferred<ReadonlyArray<string> | null, ThreadVmEditorError>
  >();
  const settleSignIn = (
    threadId: ThreadId,
    outcome: ReadonlyArray<string> | null | ThreadVmEditorError,
  ) =>
    Effect.suspend(() => {
      const waiting = signIns.get(threadId);
      if (waiting === undefined) return Effect.void;
      signIns.delete(threadId);
      return isThreadVmEditorError(outcome)
        ? Deferred.fail(waiting, outcome)
        : Deferred.succeed(waiting, outcome);
    });

  const serve = Effect.fn("VmEditorAccess.serve")(
    function* (threadId: ThreadId, socket: NodeNet.Socket) {
      const thread = yield* vmThread(threadId);
      if (thread === null) return;
      const keys = yield* confirmedKeys;
      let signedIn = false;
      const offeredKeys: string[] = [];
      const authorizedKeys = keys.map((key) => `${key.publicKey}\n`).join("");
      const vm = yield* prepare(vmThreadPlace(thread));
      const installed = yield* vm.exec({
        command: ["/bin/sh", "-c", INSTALL_KEYS, "sh", GUEST_DIRECTORY, authorizedKeys],
        stdin: yield* hostKey,
        cwd: VM_GUEST_HOME,
      });
      if (installed.exitCode !== 0) {
        return yield* new VmEditorSetupError({ message: installed.stderr.trim() });
      }
      // Its lease keeps the VM running while the editor is connected.
      const sshd = yield* vm.spawn({ command: sshdCommand(threadId, vm.vmId), cwd: VM_GUEST_HOME });
      const log = yield* sshd.stderr.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const offered = OFFERED_KEY.exec(line)?.[1];
          if (offered !== undefined) {
            if (!offeredKeys.includes(offered)) offeredKeys.push(offered);
            return Effect.void;
          }
          const accepted = ACCEPTED_FINGERPRINT.exec(line)?.[1];
          if (accepted === undefined) return Effect.logDebug("VM editor sshd", { threadId, line });
          signedIn = true;
          sockets.set(socket, accepted);
          return settleSignIn(threadId, null);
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
        // sshd reports the last offered key just before it exits, so read its log to the end.
        yield* Fiber.join(log).pipe(Effect.timeoutOption("2 seconds"));
        const refused = offeredKeys.filter(
          (offered) => !keys.some((key) => key.publicKey === offered),
        );
        yield* settleSignIn(threadId, refused);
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
  // Each open connection, with the fingerprint of the key it signed in with.
  const sockets = new Map<NodeNet.Socket, string | null>();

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
    for (const socket of sockets.keys()) socket.destroy();
  });
  yield* Effect.addFinalizer(() => closeAll);
  // Removing a key ends its connections at once, not only new ones.
  yield* (yield* settings.subscribeChanges).pipe(
    Stream.runForEach((current) =>
      Effect.sync(() => {
        const kept = new Set(current.vm.editorSshKeys.map((key) => key.fingerprint));
        for (const [socket, fingerprint] of sockets) {
          if (fingerprint !== null && !kept.has(fingerprint)) socket.destroy();
        }
      }),
    ),
    Effect.forkScoped,
  );

  const bind = (threadId: ThreadId, address: string) =>
    Effect.callback<NodeNet.Server, VmEditorSetupError>((resume) => {
      const server = NodeNet.createServer(
        { allowHalfOpen: true, pauseOnConnect: false },
        (socket) => {
          sockets.set(socket, null);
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
    if (!linux) {
      return yield* new ThreadVmEditorError({ threadId, reason: "disabled" });
    }
    if (sandboxMode) return yield* new ThreadVmEditorError({ threadId, reason: "sandbox" });
    if (fenced) return yield* new ThreadVmEditorError({ threadId, reason: "fence" });
    const thread = yield* vmThread(threadId);
    if (thread === null) return yield* new ThreadVmEditorError({ threadId, reason: "not-vm" });
    yield* hostKey.pipe(Effect.mapError(failed));
    // Started here, so a VM that can't start says so instead of the editor's retries.
    yield* prepare(vmThreadPlace(thread)).pipe(Effect.mapError(failed));
    const address = yield* listen(threadId).pipe(Effect.mapError(failed));
    const signIn = yield* Deferred.make<ReadonlyArray<string> | null, ThreadVmEditorError>();
    signIns.set(threadId, signIn);
    yield* launcher
      .launchBrowser(editorUrl(address, vmThreadFolder(thread)))
      .pipe(Effect.mapError(failed));
    const outcome = yield* Deferred.await(signIn).pipe(
      Effect.timeoutOption(SIGN_IN_WAIT),
      Effect.ensuring(
        Effect.sync(() => {
          if (signIns.get(threadId) === signIn) signIns.delete(threadId);
        }),
      ),
    );
    const refused = Option.getOrNull(outcome);
    if (refused === null) return;
    return yield* new ThreadVmEditorError({
      threadId,
      reason: "sign-in",
      offeredKeys: yield* describeOfferedKeys(refused),
    });
  });

  // The refusal in open stays for clients that offer it anyway.
  return { available: linux && !sandboxMode && !fenced, open };
});

export const layer = Layer.effect(VmEditorAccess, make);
