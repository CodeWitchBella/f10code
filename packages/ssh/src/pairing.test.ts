import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  buildRemotePairScript,
  readRemotePairOutput,
  type RemoteAccessSettings,
  type RemoteSetupPlan,
} from "./pairing.ts";

const TOKEN = "tk_$(touch${IFS}pwned)`x`'\"\\";
const LINK = "https://app.example.org/pair#token=23456789ABCD&env=e";

const local: RemoteAccessSettings = {
  ntfyUrl: "https://ntfy.example.org/",
  ntfyToken: Redacted.make(TOKEN),
  topicPrefix: "team",
  webAppUrl: "https://app.example.org/",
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

const UNCONFIGURED = { "ntfy-url": "https://ntfy.f10code.app/" };

describe("pairing over SSH", () => {
  it.effect("copies this machine's settings only from the confirmed plan, never in argv", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const remote = yield* makeRemote(UNCONFIGURED);

      const planned = yield* remote.pair();
      assert(planned.type === "needs-setup");
      assert.deepEqual(planned.plan.changes, [
        { setting: "ntfy-url", to: "https://ntfy.example.org/" },
        { setting: "topic-prefix", to: "team" },
        { setting: "ntfy-token", action: "copy" },
        { setting: "web-app-url", to: "https://app.example.org/" },
      ]);
      assert.equal(yield* remote.read("remote-enabled"), "false");
      assert.isNull(yield* remote.read("topic-prefix"));

      const label = "Isa's $(touch pwned) laptop";
      const paired = yield* remote.pair({ label, setup: planned.plan });
      assert.deepEqual(paired, { type: "paired", pairingLink: LINK });
      assert.equal(yield* remote.read("ntfy-token"), TOKEN);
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
      });
      const turnOn = yield* complete.pair();
      assert(turnOn.type === "needs-setup");
      assert.deepEqual(turnOn.plan.changes, []);

      const partial = yield* makeRemote({
        "ntfy-url": "https://ntfy.their.example/",
        "ntfy-token": "theirs",
        "web-app-url": "https://their.example/",
      });
      const replace = yield* partial.pair();
      assert(replace.type === "needs-setup");
      assert.deepEqual(replace.plan.changes, [
        {
          setting: "ntfy-url",
          from: "https://ntfy.their.example/",
          to: "https://ntfy.example.org/",
        },
        { setting: "topic-prefix", to: "team" },
        { setting: "ntfy-token", action: "replace" },
      ]);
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
