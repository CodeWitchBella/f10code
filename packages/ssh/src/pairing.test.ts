import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SshPasswordPrompt } from "./auth.ts";
import { describeHostKey } from "./hostKey.ts";
import {
  buildRemotePairScript,
  pairOverSsh,
  readRemotePairOutput,
  type RemoteAccessSettings,
  type RemoteSetupPlan,
  type RemoteSetupProposal,
} from "./pairing.ts";

const TOKEN = "tk_$(touch${IFS}pwned)`x`'\"\\";
const LINK = "https://app.example.org/pair#token=23456789ABCD&env=e";

const local: RemoteAccessSettings = {
  ntfyUrl: "https://ntfy.example.org/",
  ntfyToken: Redacted.make(TOKEN),
  topicPrefix: "team",
  webAppUrl: "https://app.example.org/",
  stunUrl: "stun:stun.example.org:3478",
};

// Answers like f10-gateway's admin CLI, keeps settings as files, and logs every command line.
const FAKE_GATEWAY = `#!/bin/sh
state=$(dirname "$0")/state
printf '%s\\n' "$*" >> "$state/argv"
get() { cat "$state/$1" 2>/dev/null; }
case "$1 $2" in
  "config get")
    [ -e "$state/stopped" ] && { echo "f10-gateway: F10 is not running (no gateway for $state); start it, or pass --state" >&2; exit 1; }
    echo "remote-enabled = $(get remote-enabled)"
    echo "ntfy-url = $(get ntfy-url)"
    if [ -s "$state/ntfy-token" ]; then echo "ntfy-token = (set)"; else echo "ntfy-token = (not set)"; fi
    echo "topic-prefix = $(get topic-prefix)"
    echo "web-app-url = $(get web-app-url)"
    echo "stun-url = $(get stun-url)"
    echo "hooks-listen = "
    ;;
  "config set")
    value=$(cat)
    if [ -e "$state/refuse-$3" ]; then echo "f10-gateway: bad value $value (invalid)" >&2; exit 1; fi
    printf '%s' "$value" > "$state/$3"
    ;;
  "status --json")
    configured=false
    [ -s "$state/topic-prefix" ] && [ -s "$state/web-app-url" ] && configured=true
    echo "{\\"enabled\\":$(get remote-enabled),\\"configured\\":$configured,\\"subscription\\":\\"live\\"}"
    ;;
  "pair --json") echo '{"pairingLinkId":"l","url":"${LINK}","expiresAt":"2026-12-22T00:00:00.000Z"}' ;;
esac
`;

const makeRemote = Effect.fn(function* (settings: Readonly<Record<string, string>> | null) {
  const fs = yield* FileSystem.FileSystem;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const home = yield* fs.makeTempDirectoryScoped();
  const bin = `${home}/.f10/gateway/bin`;
  const state = `${bin}/state`;
  if (settings !== null) {
    yield* fs.makeDirectory(state, { recursive: true });
    yield* fs.writeFileString(`${bin}/f10-gateway`, FAKE_GATEWAY, { mode: 0o755 });
    for (const [key, value] of Object.entries({ "remote-enabled": "false", ...settings })) {
      yield* fs.writeFileString(`${state}/${key}`, value);
    }
  }
  const read = (key: string) =>
    fs.readFileString(`${state}/${key}`).pipe(Effect.orElseSucceed(() => null));
  const pair = (input: { readonly label?: string; readonly setup?: RemoteSetupPlan } = {}) =>
    spawner
      .string(
        ChildProcess.make("sh", ["-s"], {
          env: { HOME: home, PATH: process.env.PATH },
          extendEnv: false,
          cwd: home,
          stdin: { stream: Stream.make(new TextEncoder().encode(buildRemotePairScript(input))) },
        }),
      )
      .pipe(Effect.map((stdout) => readRemotePairOutput(stdout, local, input.setup)));
  return { home, state, read, pair };
});

const UNCONFIGURED = {
  "ntfy-url": "https://ntfy.f10code.app/",
  "stun-url": "stun:stun.f10code.app:443",
};
const settingsOf = ({ expectedConfig: _config, values: _values, ...settings }: RemoteSetupPlan) =>
  settings;

describe("pairing over SSH", () => {
  it.effect("copies this machine's settings only from the confirmed plan, never in argv", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const remote = yield* makeRemote(UNCONFIGURED);

      const planned = yield* remote.pair();
      assert(planned.type === "needs-setup");
      assert.deepEqual(settingsOf(planned.plan), {
        ntfyUrl: { value: "https://ntfy.example.org/", copied: true },
        ntfyToken: "copied",
        topicPrefix: { value: "team", copied: true },
        webAppUrl: { value: "https://app.example.org/", copied: true },
        stunUrl: { value: "stun:stun.example.org:3478", copied: true },
      });
      assert.equal(yield* remote.read("remote-enabled"), "false");
      assert.isNull(yield* remote.read("topic-prefix"));

      const label = "Isa's $(touch pwned) laptop";
      const paired = yield* remote.pair({ label, setup: planned.plan });
      assert.deepEqual(paired, { type: "paired", pairingLink: LINK, remoteSetUp: true });
      assert.equal(yield* remote.read("ntfy-token"), TOKEN);
      assert.equal(yield* remote.read("stun-url"), "stun:stun.example.org:3478");
      assert.equal(yield* remote.read("remote-enabled"), "true");
      const argv = yield* remote.read("argv");
      assert.include(argv, `pair --json --ttl 5m --label ${label}\n`);
      assert.notInclude(argv, "tk_");
      assert.isFalse(yield* fs.exists(`${remote.home}/pwned`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("changes nothing when the remote was reconfigured after the plan", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const remote = yield* makeRemote(UNCONFIGURED);
      const planned = yield* remote.pair();
      assert(planned.type === "needs-setup");
      yield* fs.writeFileString(`${remote.state}/topic-prefix`, "theirs");

      assert.deepEqual(yield* remote.pair({ setup: planned.plan }), { type: "remote-changed" });
      assert.equal(yield* remote.read("topic-prefix"), "theirs");
      assert.equal(yield* remote.read("remote-enabled"), "false");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a remote's own settings and names the ones it would replace", () =>
    Effect.gen(function* () {
      const complete = yield* makeRemote({
        "ntfy-url": "https://ntfy.their.example/",
        "topic-prefix": "theirs",
        "web-app-url": "https://their.example/",
        "stun-url": "stun:stun.f10code.app:443",
      });
      const turnOn = yield* complete.pair();
      assert(turnOn.type === "needs-setup");
      assert.deepEqual([...turnOn.plan.values.keys()], ["remote-enabled"]);
      assert.deepEqual(settingsOf(turnOn.plan), {
        ntfyUrl: { value: "https://ntfy.their.example/", copied: false },
        ntfyToken: "none",
        topicPrefix: { value: "theirs", copied: false },
        webAppUrl: { value: "https://their.example/", copied: false },
        stunUrl: { value: "stun:stun.f10code.app:443", copied: false },
      });

      const partial = yield* makeRemote({
        "ntfy-url": "https://ntfy.their.example/",
        "ntfy-token": "theirs",
        "stun-url": "stun:stun.their.example",
        "web-app-url": "https://their.example/",
      });
      const replace = yield* partial.pair();
      assert(replace.type === "needs-setup");
      assert.deepEqual(settingsOf(replace.plan), {
        ntfyUrl: {
          value: "https://ntfy.example.org/",
          copied: true,
          replaces: "https://ntfy.their.example/",
        },
        ntfyToken: "replaced",
        topicPrefix: { value: "team", copied: true },
        webAppUrl: { value: "https://their.example/", copied: false },
        stunUrl: { value: "stun:stun.their.example", copied: false },
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("stops at a refused setting without repeating the token", () =>
    Effect.gen(function* () {
      const remote = yield* makeRemote({ ...UNCONFIGURED, "refuse-ntfy-token": "" });
      const planned = yield* remote.pair();
      assert(planned.type === "needs-setup");
      assert.deepEqual(yield* remote.pair({ setup: planned.plan }), {
        type: "failed",
        step: "setup",
        detail: "f10-gateway: bad value [redacted] (invalid)",
        partlySetUp: true,
      });
      assert.equal(yield* remote.read("remote-enabled"), "false");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Runs the script it gets, and KnownHostsCommand as ssh does, with the key in `$HOME/host-key`.
  const FAKE_SSH = `#!/bin/sh
for arg in "$@"; do
  case $arg in
    -G) printf 'hostname 192.0.2.1\\nuser tester\\nport 2222\\n'; exit 0 ;;
    KnownHostsCommand=*) command=\${arg#KnownHostsCommand=} ;;
  esac
done
if [ -n "$command" ]; then
  key=$(cut -d ' ' -f 1,2 "$HOME/host-key")
  command=\${command%%%I*}
  eval "$command ORDER host NONE NONE" || { echo "KnownHostsCommand failed" >&2; exit 255; }
  eval "$command HOSTNAME host $key" || { echo "KnownHostsCommand failed" >&2; exit 255; }
fi
tee -a "$HOME/received" | sh -s
`;

  it.effect("sends settings only after the user agreed, and only to the key they saw", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const remote = yield* makeRemote(UNCONFIGURED);
      const { home } = remote;
      yield* fs.writeFileString(`${home}/ssh`, FAKE_SSH, { mode: 0o755 });
      for (const name of ["host-key", "other-key"]) {
        yield* spawner.string(
          ChildProcess.make("ssh-keygen", ["-qt", "ed25519", "-N", "", "-f", `${home}/${name}`]),
        );
        yield* fs.rename(`${home}/${name}.pub`, `${home}/${name}`);
      }
      const inHome = ChildProcessSpawner.make((command) =>
        spawner.spawn(
          command._tag === "StandardCommand"
            ? ChildProcess.make(command.command, command.args, {
                ...command.options,
                env: {
                  ...command.options.env,
                  HOME: home,
                  PATH: `${home}:${process.env.PATH}`,
                },
              })
            : command,
        ),
      );
      const target = { alias: "devbox", hostname: "devbox", username: null, port: null };
      const pair = (confirmSetup: (proposal: RemoteSetupProposal) => Effect.Effect<boolean>) =>
        pairOverSsh(target, { secrets: new Map(), local, confirmSetup }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, inHome),
          Effect.result,
        );
      const received = fs.readFileString(`${home}/received`);

      let proposal: RemoteSetupProposal | undefined;
      const declined = yield* pair((asked) =>
        Effect.sync(() => {
          proposal = asked;
          return false;
        }),
      );
      assert(declined._tag === "Success");
      assert.deepEqual(declined.success, { type: "setup-cancelled" });
      assert.deepEqual(proposal?.connection, {
        alias: "devbox",
        hostname: "192.0.2.1",
        username: "tester",
        port: 2222,
      });
      assert.match(proposal?.hostKey?.fingerprint ?? "", /^SHA256:/u);
      assert.notInclude(yield* received, "tk_");

      const changed = yield* pair(() =>
        fs.copyFile(`${home}/other-key`, `${home}/host-key`).pipe(Effect.as(true), Effect.orDie),
      );
      assert(changed._tag === "Failure");
      assert.include(changed.failure.message, "nothing was sent");
      assert.notInclude(yield* received, "tk_");
      assert.equal(yield* remote.read("remote-enabled"), "false");

      const agreed = yield* pair(() => Effect.succeed(true));
      assert(agreed._tag === "Success");
      assert.equal(agreed.success.type, "paired");
      assert.equal(yield* remote.read("ntfy-token"), TOKEN);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          SshPasswordPrompt.disabledLayer,
          SecureRandom.layerWebCrypto,
          NodeServices.layer,
        ),
      ),
    ),
  );

  it.effect("compares a host key with known_hosts as OpenSSH reads it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();
      const makeKey = Effect.fn(function* (type: string) {
        const file = `${dir}/${type}`;
        yield* spawner.string(ChildProcess.make("ssh-keygen", ["-qt", type, "-N", "", "-f", file]));
        return (yield* fs.readFileString(`${file}.pub`)).split(" ").slice(0, 2).join(" ");
      });
      const key = yield* makeKey("ed25519");
      const other = yield* makeKey("ecdsa");
      const knownHosts = `${dir}/known_hosts`;
      yield* fs.writeFileString(
        knownHosts,
        [
          `hashed,192.0.2.1 ${key}`,
          `[ported]:2222 ${key}`,
          `both ${other}`,
          `both ${key}`,
          `changed ${other}`,
          `revoked ${key}`,
          `@revoked revoked ${key}`,
          `@cert-authority signed ${key}`,
          "",
        ].join("\n"),
      );
      yield* spawner.string(ChildProcess.make("ssh-keygen", ["-H", "-f", knownHosts]));
      assert.notInclude(yield* fs.readFileString(knownHosts), "hashed");

      const [type, data] = key.split(" ");
      const trust = (name: string, file = knownHosts) =>
        describeHostKey({ name, type: type!, key: data! }, file).pipe(
          Effect.map((described) => described?.trust),
        );
      assert.equal(yield* trust("hashed"), "trusted");
      assert.equal(yield* trust("[ported]:2222"), "trusted");
      assert.equal(yield* trust("both"), "trusted");
      assert.equal(yield* trust("changed"), "different");
      assert.equal(yield* trust("revoked"), "revoked");
      assert.equal(yield* trust("ported"), "unlisted");
      assert.equal(yield* trust("signed"), "unlisted");
      assert.equal(yield* trust("hashed", `${dir}/missing`), "unlisted");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells a missing F10 from a stopped one", () =>
    Effect.gen(function* () {
      const missing = yield* (yield* makeRemote(null)).pair();
      assert.equal(missing.type, "not-installed");
      const stopped = yield* (yield* makeRemote({ stopped: "" })).pair();
      assert.deepEqual(stopped, { type: "not-running" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("keeps an answer it can't read out of the result", () => {
    for (const answer of [LINK, `{"url":{"x":"${LINK}"}}`, `{"url":"${LINK}`]) {
      const result = readRemotePairOutput(`motd\n@@f10-ssh:pair@@\n${answer}\n`, local);
      assert.deepEqual(result, { type: "failed", step: "pair", detail: "", partlySetUp: false });
    }
  });
});
