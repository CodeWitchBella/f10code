import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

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
  // As with `accept-new`, a connection adds the key to known_hosts. A connection that doesn't rule
  // out sharing, or another way around the key check, skips that command.
  const FAKE_SSH = `#!/bin/sh
checks=0
for arg in "$@"; do
  case $arg in
    -G)
      printf 'hostname 192.0.2.1\\nuser tester\\nport 2222\\nuserknownhostsfile %s/known /missing\\n' "$HOME"
      cat "$HOME/extra-config" 2>/dev/null
      exit 0
      ;;
    ControlMaster=no | ControlPath=none | VerifyHostKeyDNS=no | NoHostAuthenticationForLocalhost=no) checks=$((checks + 1)) ;;
    KnownHostsCommand=*) command=\${arg#KnownHostsCommand=} ;;
  esac
done
known() {
  eval "$(printf '%s' "$command" | sed "s|%I|$1|;s|%H|$2|;s|%t|$3|;s|%K|$4|")" && return
  echo "KnownHostsCommand failed" >&2
  exit 255
}
key=$(cut -d ' ' -f 1,2 "$HOME/host-key")
if [ -n "$command" ] && [ "$checks" = 4 ]; then
  known ORDER host NONE NONE
  known HOSTNAME host $key
fi
echo "host $key" >> "$HOME/known"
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
      const proposals: RemoteSetupProposal[] = [];
      const pair = (
        answer: Effect.Effect<{ readonly type: "setup-cancelled" } | null>,
        to: DesktopSshEnvironmentTarget = target,
      ) =>
        pairOverSsh(to, {
          secrets: new Map(),
          local,
          confirmSetup: (proposal) => {
            proposals.push(proposal);
            return answer;
          },
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, inHome),
          Effect.result,
        );
      const cancel = Effect.succeed({ type: "setup-cancelled" as const });
      const received = fs.readFileString(`${home}/received`);

      for (const name of ["dev box", "dev\u2800box", "e\u0301\u0301\u0301", "a".repeat(256)]) {
        for (const hostile of [{ alias: name }, { hostname: name }, { username: name }]) {
          const refused = yield* pair(Effect.succeed(null), { ...target, ...hostile });
          assert(refused._tag === "Failure");
          assert.equal(refused.failure._tag, "SshInvalidTargetError");
        }
      }
      assert.isFalse(yield* fs.exists(`${home}/received`));

      const declined = yield* pair(cancel);
      assert(declined._tag === "Success");
      assert.deepEqual(declined.success, { type: "setup-cancelled" });
      assert.deepEqual(proposals[0]?.connection, {
        alias: "devbox",
        hostname: "192.0.2.1",
        username: "tester",
        port: 2222,
      });
      assert.match(proposals[0]?.hostKey?.fingerprint ?? "", /^SHA256:/u);
      assert.notInclude(yield* received, "tk_");

      const changed = yield* pair(
        fs.copyFile(`${home}/other-key`, `${home}/host-key`).pipe(Effect.as(null), Effect.orDie),
      );
      assert(changed._tag === "Failure");
      assert.include(changed.failure.message, "nothing was sent");
      assert.notInclude(yield* received, "tk_");
      assert.equal(yield* remote.read("remote-enabled"), "false");

      yield* fs.writeFileString(`${home}/extra-config`, "knownhostscommand /usr/bin/keys\n");
      const ownCommand = yield* pair(Effect.succeed(null));
      assert(ownCommand._tag === "Success");
      assert.deepEqual(ownCommand.success, { type: "known-hosts-command" });
      yield* fs.remove(`${home}/extra-config`);

      const keyFile = yield* fs.readFileString(`${home}/host-key`);
      yield* fs.writeFileString(`${home}/host-key`, "ssh-ed25519 unreadable\n");
      const unreadable = yield* pair(Effect.succeed(null));
      assert(unreadable._tag === "Failure");
      assert.include(unreadable.failure.message, "nothing was changed");
      assert.notInclude(yield* received, "tk_");
      yield* fs.writeFileString(`${home}/host-key`, keyFile);

      yield* fs.remove(`${home}/known`);
      const agreed = yield* pair(Effect.succeed(null));
      assert(agreed._tag === "Success");
      assert.equal(agreed.success.type, "paired");
      assert.equal(yield* remote.read("ntfy-token"), TOKEN);
      // The connection that is about to add the key doesn't count as this computer knowing it.
      assert.deepEqual(
        proposals.map(({ hostKey }) => hostKey?.trust),
        ["unlisted", "trusted", "unlisted"],
      );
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
      const makeKey = Effect.fn(function* (type: string, name = type) {
        const file = `${dir}/${name}`;
        yield* spawner.string(ChildProcess.make("ssh-keygen", ["-qt", type, "-N", "", "-f", file]));
        return (yield* fs.readFileString(`${file}.pub`)).split(" ").slice(0, 2).join(" ");
      });
      const key = yield* makeKey("ed25519");
      const other = yield* makeKey("ed25519", "other");
      const otherType = yield* makeKey("ecdsa");
      const [type, data] = key.split(" ");
      const describeKey = (name: string, knownHosts: string) =>
        describeHostKey({ name, type: type!, key: data! }, knownHosts);
      const fingerprint = (yield* describeKey("any", ""))?.fingerprint;
      const file = `${dir}/known_hosts`;
      yield* fs.writeFileString(
        file,
        [
          `hashed,192.0.2.1 ${key}`,
          `[ported]:2222 ${key}`,
          `both ${other}`,
          `both ${key}`,
          `changed ${other}`,
          `other-type ${otherType}`,
          `revoked ${key}`,
          `@revoked revoked ${key}`,
          `@cert-authority signed ${key}`,
          `commented ${key} root@host`,
          `commented-changed ${other} root@host`,
          `commented-lie ${other} ${fingerprint}`,
          `@revoked commented-revoked ${key} root@host`,
          "",
        ].join("\n"),
      );
      yield* spawner.string(ChildProcess.make("ssh-keygen", ["-H", "-f", file]));
      const knownHosts = yield* fs.readFileString(file);
      assert.notInclude(knownHosts, "hashed");

      for (const [name, trust] of Object.entries({
        hashed: "trusted",
        "[ported]:2222": "trusted",
        both: "trusted",
        changed: "different",
        "other-type": "other-type",
        revoked: "revoked",
        ported: "unlisted",
        signed: "unlisted",
        commented: "trusted",
        "commented-changed": "different",
        "commented-lie": "different",
        "commented-revoked": "revoked",
      })) {
        assert.equal((yield* describeKey(name, knownHosts))?.trust, trust, name);
      }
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

  it.each([
    ["x86_64", "fedora"],
    ["aarch64", "fedora"],
    ["riscv64", "unsupported"],
  ] as const)(
    "offers an install on Linux %s only where F10 has a server: %s",
    (machine, platform) => {
      const outcome = readRemotePairOutput(
        `@@f10-ssh:not-installed@@\nLinux\n${machine}\n/home/me\nfedora\n`,
        local,
      );
      assert.deepInclude(outcome, { type: "not-installed", platform });
    },
  );

  it("keeps an answer it can't read out of the result", () => {
    for (const answer of [LINK, `{"url":{"x":"${LINK}"}}`, `{"url":"${LINK}`]) {
      const result = readRemotePairOutput(`motd\n@@f10-ssh:pair@@\n${answer}\n`, local);
      assert.deepEqual(result, { type: "failed", step: "pair", detail: "", partlySetUp: false });
    }
  });
});
