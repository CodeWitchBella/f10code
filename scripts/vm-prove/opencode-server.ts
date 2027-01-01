/**
 * What the parts of `vm:prove:acp` for the real OpenCode share: a throwaway server whose OpenCode
 * instances run in login VMs and ask a scripted model.
 */
import * as NodeTls from "node:tls";

import type { VmId } from "@t3tools/contracts/vm";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { vmUnitName } from "@t3tools/vm-firecracker/process-records";
import { generateLeafKey, issueLeaf, loadOrCreateCa } from "@t3tools/vm-firecracker/proxy";
import { shortHash } from "@t3tools/vm-firecracker/runtime";
import * as SystemdUnits from "@t3tools/vm-firecracker/systemd";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { openCodeDrive } from "../../apps/server/src/orchestration-v2/Adapters/AcpVmOpenCode.ts";
import {
  checkHost,
  encodeJson,
  exec,
  findImage,
  makeFixtures,
  readVmRecords,
  reapVms,
  startServer,
} from "../vm-prove.ts";
import { type SeenChat, startScriptedChat } from "./scripted-chat.ts";

/** A name that resolves, as the proxy asks for; the connection goes to the scripted model. */
export const MODEL_HOST = "example.net";

export const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
export const order = (
  calls: ReadonlyArray<readonly [tool: string, input: Readonly<Record<string, unknown>>]>,
) => calls.map(([tool, input]) => `CALL: ${tool} ${JSON.stringify(input)}`).join("\n");

/** OpenCode's config for the scripted provider, whose key is `apiKey`. */
export const scriptedProvider = (apiKey: string, models: Readonly<Record<string, object>>) => ({
  providers: {
    scripted: {
      name: "Scripted",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `https://${MODEL_HOST}/v1`, apiKey },
      models,
    },
  },
});

// Waits for commands in the login VM, which has no shell for the app. One is enough for all its agents.
// Not beside T3 Code's own run for a name, which ends at once and takes this with it.
export const AT_LOGIN = `[ "$PWD" = /tmp/t3 ] || setsid -f flock -n /tmp/vm-prove-commands /bin/sh -c 'while :; do
  curl -s --max-time 60 https://${MODEL_HOST}/command > /tmp/vm-prove-command
  [ -s /tmp/vm-prove-command ] && /bin/bash /tmp/vm-prove-command 2>&1 | curl -s --data-binary @- https://${MODEL_HOST}/answer
  sleep 0.2
done' >/dev/null 2>&1 </dev/null`;

export const DATABASE = `import sqlite3,os,json,time
db = sqlite3.connect(os.path.expanduser("~/.local/share/opencode/opencode.db"))`;
// As the sign-in of an OpenCode account leaves it. Only the first process finds none.
export const SIGN_IN = `exec 8> /tmp/vm-prove-sign-in
flock 8
if [ ! -e "$HOME/.vm-prove-signed-in" ]; then
/opt/claude/opencode models --standalone >/dev/null 2>&1 </dev/null
python3 - <<'PYTHON'
${DATABASE}
value = {"type": "oauth", "methodID": "device", "access": "access-0", "refresh": "refresh-0", "expires": 1, "metadata": {"server": "https://${MODEL_HOST}"}}
now = int(time.time() * 1000)
db.execute("insert into credential (id, integration_id, label, value, active, time_created, time_updated) values (?, ?, ?, ?, 1, ?, ?)", ("cred_vmprove", "opencode", "default", json.dumps(value), now, now))
db.commit()
PYTHON
touch "$HOME/.vm-prove-signed-in"
sync
fi
exec 8>&-`;

/** An account whose refresh tokens work once, and whose access tokens are due for renewal at once. */
export const makeAccount = () => {
  const renewals: Array<string> = [];
  const refused: Array<string> = [];
  let held: PromiseWithResolvers<void> | undefined;
  let waiting = 0;
  return {
    renewals,
    refused,
    /** Keeps the answers to renewals back, which use up their token all the same. */
    hold: () => void (held = Promise.withResolvers<void>()),
    release: () => {
      held?.resolve();
      held = undefined;
    },
    waiting: () => waiting,
    answer: async (route: string, body: string) => {
      if (route !== "/auth/device/token") return undefined;
      const used = /refresh-\d+/u.exec(body)?.[0] ?? "none";
      if (used !== `refresh-${renewals.length}`) {
        refused.push(used);
        return { status: 400, body: '{"error":"invalid_grant"}' };
      }
      renewals.push(used);
      const { length } = renewals;
      waiting += 1;
      await held?.promise;
      waiting -= 1;
      // It renews what lasts for less than five minutes.
      return {
        body: `{"access_token":"access-${length}","refresh_token":"refresh-${length}","expires_in":301}`,
      };
    },
  };
};

export interface OpenCodeProofOptions {
  readonly images: Option.Option<string>;
  readonly logs: Option.Option<string>;
  readonly drives: Option.Option<string>;
}

export const setUpOpenCode = Effect.fn("vmProve.setUpOpenCode")(function* (
  options: OpenCodeProofOptions,
  {
    name,
    instances,
    settings,
    projectFiles,
    other,
    hosts = [],
  }: {
    readonly name: string;
    /** By provider instance, how `vm-acp/server.ts` changes the recipe. */
    readonly instances: Readonly<
      Record<
        string,
        {
          readonly before: string;
          readonly env: Readonly<Record<string, string>>;
          readonly command?: ReadonlyArray<string>;
        }
      >
    >;
    /** Of the server, beside the instances. Gets the proof's folder. */
    readonly settings: (temp: string) => object;
    readonly projectFiles: Readonly<Record<string, string>>;
    /** Answers what OpenCode asks the model's host for beside a model. */
    readonly other?: Parameters<typeof startScriptedChat>[1];
    /** Real names that the script stands in for too. */
    readonly hosts?: ReadonlyArray<string>;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  yield* checkHost();
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: `t3-vm-prove-${name}-` });
  const image = yield* findImage({
    images: options.images,
    home: yield* HostProcess.HomeDirectory,
    temp,
  });
  const logs = Option.getOrElse(options.logs, () => temp);
  yield* fs.makeDirectory(logs, { recursive: true });
  const base = path.join(temp, "base");
  const home = path.join(temp, "home");
  yield* fs.makeDirectory(home);
  yield* fs.makeDirectory(path.join(base, "userdata"), { recursive: true, mode: 0o700 });
  yield* fs.makeDirectory(path.join(base, "vm", "images"), { recursive: true });
  yield* fs.symlink(path.resolve(image), path.join(base, "vm", "images", path.basename(image)));

  // A VM links its drives, so they have to be on its file system.
  const drive = path.join(base, "vm", "opencode.squashfs");
  if (Object.keys(instances).length > 0) {
    yield* Console.log("Making OpenCode's drive, which downloads it the first time...");
    const made = yield* openCodeDrive({
      directory: Option.getOrElse(options.drives, () => path.join(temp, "drives")),
      searchPath: env.PATH,
    }).pipe(Effect.provide([FetchHttpClient.layer, NodeCrypto.layer]));
    yield* fs.copyFile(made, drive);
  }

  const ca = yield* loadOrCreateCa(path.join(base, "vm", "proxy-ca.pem"));
  const leafKey = generateLeafKey();
  const key = leafKey.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const now = yield* Clock.currentTimeMillis;
  const certFor = (host: string) => issueLeaf(ca, host, leafKey.publicKey, now).certificate;
  const commands = yield* Queue.unbounded<string>();
  const answers = yield* Queue.unbounded<string>();
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const models = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startScriptedChat(
        {
          key,
          cert: certFor(MODEL_HOST),
          SNICallback: (host, done) =>
            done(null, NodeTls.createSecureContext({ key, cert: certFor(host) })),
        },
        async (request, body) => {
          if (request.url === "/command") {
            return { body: Option.getOrElse(await runPromise(Queue.poll(commands)), () => "") };
          }
          if (request.url !== "/answer") return other?.(request, body);
          Queue.offerUnsafe(answers, body);
          return { body: "" };
        },
      ),
    ),
    (server) => Effect.sync(() => server.close()),
  );

  yield* fs.writeFileString(
    path.join(base, "userdata", "settings.json"),
    yield* encodeJson({
      providerInstances: {
        ...Object.fromEntries(
          Object.keys(instances).map((id) => [
            id,
            {
              driver: "acpRegistry",
              enabled: true,
              config: { source: "local", commandPath: "opencode", commandArgs: ["acp"] },
            },
          ]),
        ),
        claudeAgent: { driver: "claudeAgent", enabled: false },
        codex: { driver: "codex", enabled: false },
      },
      ...settings(temp),
    }),
  );

  const fixtures = yield* makeFixtures(path.join(temp, "w"));
  for (const [file, text] of Object.entries(projectFiles)) {
    const target = path.join(fixtures.project, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, text);
  }
  const git = (...args: ReadonlyArray<string>) =>
    exec("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: fixtures.project,
      env: { PATH: env.PATH, HOME: home },
    });
  yield* git("add", "--all", ...Object.keys(projectFiles));
  yield* git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "Files");
  yield* git("push", "-q", "origin", "main");

  yield* Effect.addFinalizer(() => reapVms(base).pipe(Effect.ignore));
  const entry = yield* path.fromFileUrl(
    new URL("../../apps/server/scripts/vm-acp/server.ts", import.meta.url),
  );
  const logins = yield* encodeJson(
    Object.fromEntries(
      Object.entries(instances).map(([id, openCode]) => [
        id,
        { drive, hosts: [MODEL_HOST], openCode },
      ]),
    ),
  );
  const start = Effect.fn("vmProve.startOpenCodeServer")(function* (
    logFile: string,
    more: Readonly<Record<string, string>> = {},
  ) {
    return yield* startServer({
      base,
      packaged: undefined,
      scripted: undefined,
      logFile: path.join(logs, logFile),
      source: {
        entry,
        env: {
          HOME: home,
          PATH: env.PATH ?? "",
          // Without any, its instances run as their settings say.
          ...(Object.keys(instances).length === 0 ? {} : { VM_PROVE_LOGINS: logins }),
          VM_PROVE_MODELS: yield* encodeJson({
            hosts: [MODEL_HOST, ...hosts],
            port: models.port,
          }),
          ...more,
        },
      },
    });
  });
  const units = yield* SystemdUnits.SystemdUnits;
  const recordOf = (vmId: VmId) =>
    Effect.map(readVmRecords(base), (records) =>
      records.find(({ unit, stateDir }) => unit === vmUnitName(shortHash(`${stateDir}\0${vmId}`))),
    );
  return {
    temp,
    home,
    logs,
    base,
    fixtures,
    models,
    start,
    recordOf,
    /** What a command prints in a login VM whose instance has `AT_LOGIN` before its start. */
    atLogin: Effect.fnUntraced(function* (command: string) {
      // One that took too long can still have answered.
      yield* Effect.all([Queue.clear(commands), Queue.clear(answers)]);
      yield* Queue.offer(commands, command);
      return yield* Queue.take(answers).pipe(Effect.timeout("1 minute"));
    }),
    /** Cuts a VM off, as a crash does. */
    stopVm: Effect.fnUntraced(function* (vmId: VmId) {
      const record = yield* recordOf(vmId);
      if (record === undefined) return yield* Effect.die("The VM isn't running.");
      yield* units.stop(record.unit);
    }),
    /** What `effect` had OpenCode ask of the model. */
    asked: Effect.fnUntraced(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
      const from = models.seen.length;
      const started = yield* Clock.currentTimeMillis;
      const result = yield* effect;
      const requests: ReadonlyArray<SeenChat> = models.seen.slice(from);
      return {
        result,
        requests,
        firstAfter: `${(((requests[0]?.at ?? Number.NaN) - started) / 1000).toFixed(1)} s`,
      };
    }),
  };
});
