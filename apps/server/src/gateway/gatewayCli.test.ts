// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads the fixture the gateway's Rust tests read too.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RtcCreatePairingLinkResult } from "@t3tools/contracts/rtc";
import { RtcGatewayStatus } from "@t3tools/contracts/rtcAuth";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

import * as ProcessRunner from "../processRunner.ts";
import {
  formatGatewayPairOutput,
  gatewayStatus,
  pairThroughGateway,
  turnOnRemoteAccess,
} from "./gatewayCli.ts";

const fixture = JSON.parse(
  NodeFS.readFileSync(
    new URL("../../../../nix/f10-rtc-native/gateway/tests/fixtures/cli-json.json", import.meta.url),
    "utf8",
  ),
) as { readonly pair: { readonly url: string }; readonly status: unknown };

const decodePair = Schema.decodeUnknownEffect(Schema.toCodecJson(RtcCreatePairingLinkResult));
const decodeStatus = Schema.decodeUnknownEffect(Schema.toCodecJson(RtcGatewayStatus));

/** A stub `f10-gateway` that records its argv and answers like the real one. */
const stubGateway = (answer: {
  readonly stdout?: string;
  readonly stderr?: string;
  /** What `config get` prints; without it that fails like everything else. */
  readonly config?: string;
  code: number;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-gateway-stub-" });
    const gateway = path.join(dir, "f10-gateway");
    const argvPath = path.join(dir, "argv");
    const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
    yield* fs.writeFileString(
      gateway,
      [
        "#!/bin/sh",
        ...(answer.config === undefined
          ? []
          : [
              `if [ "$1 $2" = "config get" ]; then printf '%s' ${quote(answer.config)}; exit 0; fi`,
            ]),
        `printf '%s\\n' "$@" > ${quote(argvPath)}`,
        `printf '%s' ${quote(answer.stdout ?? "")}`,
        `printf '%s' ${quote(answer.stderr ?? "")} >&2`,
        `exit ${answer.code}`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(gateway, 0o755);
    return {
      gateway,
      argv: fs.readFileString(argvPath).pipe(Effect.map((text) => text.trimEnd().split("\n"))),
    };
  });

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))(
  "f10-gateway from the host CLI",
  (it) => {
    it.effect("decodes the shared pair and status fixture with the f10-auth types", () =>
      Effect.gen(function* () {
        assert.equal((yield* decodePair(fixture.pair)).pairingLinkId, "lnk_7f3c2a");
        assert.equal((yield* decodeStatus(fixture.status)).fence, "flatpak");
      }),
    );

    it.effect("pairs through f10-gateway pair --json and prints only what the gateway said", () =>
      Effect.gen(function* () {
        // A control character that could hide or fake part of the link.
        const pair = { ...fixture.pair, url: fixture.pair.url.replace("/pair#", "/pair\u202e#") };
        const stub = yield* stubGateway({ stdout: JSON.stringify(pair), code: 0 });
        const link = yield* pairThroughGateway({
          gateway: stub.gateway,
          stateDir: "/home/u/.f10/gateway",
          scopes: ["orchestration:read", "access:read"],
          ttl: Option.some(Duration.minutes(90)),
          label: Option.some("Phone"),
        });
        assert.deepEqual(yield* stub.argv, [
          "pair",
          "--json",
          "--state",
          "/home/u/.f10/gateway",
          "--scopes",
          "orchestration:read,access:read",
          "--ttl",
          "90m",
          "--label",
          "Phone",
        ]);
        const output = formatGatewayPairOutput({
          // A label with a terminal escape that would hide what follows.
          hostLabel: "box\u001b[8m\u202e",
          link,
          renderQr: (url) => `[qr ${url}]`,
        });
        assert.notMatch(output, /[\u001b\u202e]/);
        assert.include(output, "Pairing with box[8m (end-to-end encrypted).");
        assert.include(output, `[qr ${fixture.pair.url}]`);
        // As text, the link alone must not be enough to pair.
        assert.equal(output.replace(`[qr ${fixture.pair.url}]`, "").includes("token"), false);
        assert.include(output, "Pairing link: https://app.example/pair#env=6f1d2c3b");
        assert.include(output, "Code: 2345-6789-ABCD");
        assert.include(output, "Expires: 2026-12-19T12:30:00.000Z");
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
    );

    it.effect("reports the gateway's refusal without its control characters", () =>
      Effect.gen(function* () {
        const stub = yield* stubGateway({
          stderr: "f10-gateway: not implemented yet\u001b[31m\n",
          code: 1,
        });
        const error = yield* Effect.flip(
          pairThroughGateway({
            gateway: stub.gateway,
            stateDir: "/s",
            scopes: [],
            ttl: Option.none(),
            label: Option.none(),
          }),
        );
        assert.equal(
          error.message,
          "f10-gateway could not create a pairing link: f10-gateway: not implemented yet[31m",
        );
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
    );

    it.effect("says what remote access lacks, and the commands that set it up", () =>
      Effect.gen(function* () {
        const failure = (settings: Record<string, string>, stateDir: string) =>
          Effect.gen(function* () {
            const config = {
              "remote-enabled": "false",
              "ntfy-url": "https://ntfy.f10code.app/",
              "ntfy-token": "(not set)",
              "topic-prefix": "",
              "web-app-url": "",
              ...settings,
            };
            const stub = yield* stubGateway({
              stderr: "f10-gateway: refused\n",
              config: Object.entries(config)
                .map(([key, value]) => `${key} = ${value}\n`)
                .join(""),
              code: 1,
            });
            const error = yield* Effect.flip(
              pairThroughGateway({
                gateway: stub.gateway,
                stateDir,
                scopes: [],
                ttl: Option.none(),
                label: Option.none(),
              }),
            );
            return {
              // What the CLI prints in place of a stack trace.
              shown: String(error[CliError.userMessage]).replaceAll(stub.gateway, "GATEWAY"),
            };
          });
        const fresh = yield* failure({}, "/home/u/.f10/gateway");
        assert.match(fresh.shown, /^ {2}GATEWAY config set topic-prefix [0-9a-f]{18}$/mu);
        assert.include(fresh.shown, "\n  GATEWAY config set web-app-url https://app.f10code.app\n");
        assert.include(fresh.shown, "the web app the F10 team hosts");
        assert.include(fresh.shown, "\n  GATEWAY config set remote-enabled true\n");
        assert.notInclude(fresh.shown, "config set ntfy-url");
        assert.include(fresh.shown, "servers the F10 team runs");

        const ownNtfy = yield* failure(
          { "ntfy-url": "https://ntfy.test/" },
          "/home/u/.f10/gateway",
        );
        assert.include(ownNtfy.shown, "\n  GATEWAY config set web-app-url '<your web app URL>'\n");
        assert.notInclude(ownNtfy.shown, "the web app the F10 team hosts");

        const onlyOff = yield* failure(
          {
            "topic-prefix": "abc",
            "web-app-url": "https://f10.test",
            "ntfy-url": "https://ntfy.test/",
          },
          "/srv/my home/gateway",
        );
        assert.include(
          onlyOff.shown,
          "\n  GATEWAY config set remote-enabled true --state '/srv/my home/gateway'",
        );
        assert.notInclude(onlyOff.shown, "topic-prefix");
        assert.notInclude(onlyOff.shown, "servers the F10 team runs");

        // Set up, so the gateway refused for another reason (a managed policy), which it gives.
        const ready = yield* failure(
          { "remote-enabled": "true", "topic-prefix": "abc", "web-app-url": "https://f10.test" },
          "/home/u/.f10/gateway",
        );
        assert.include(ready.shown, "refused");
        assert.notInclude(ready.shown, "config set");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.HomeDirectory, "/home/u"),
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(ProcessRunner.layer),
      ),
    );

    it.effect("turns remote access on last, keeps what is set and says where it stopped", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        /** A stub that keeps its settings in files and refuses to set the `broken` one. */
        const turnOn = (settings: Record<string, string>, answers: Array<string>, broken = "-") =>
          Effect.gen(function* () {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "f10-gateway-stub-" });
            const initial = {
              "ntfy-url": "https://ntfy.test/",
              "topic-prefix": "",
              "web-app-url": "",
              "remote-enabled": "false",
              ...settings,
            };
            for (const [key, value] of Object.entries(initial)) {
              yield* fs.writeFileString(path.join(dir, key), value);
            }
            const gateway = path.join(dir, "f10-gateway");
            yield* fs.writeFileString(
              gateway,
              `#!/bin/sh
cd '${dir}'
if [ "$2" = get ]; then
  for key in ntfy-url topic-prefix web-app-url remote-enabled; do echo "$key = $(cat $key)"; done
  exit 0
fi
value=$(cat)
echo "$3" >> order
[ "$3" = '${broken}' ] && { echo 'f10-gateway: F10 is not running' >&2; exit 1; }
case "$value" in http:*) echo 'f10-gateway: webAppUrl (invalid)' >&2; exit 1;; esac
printf %s "$value" > "$3"
`,
            );
            yield* fs.chmod(gateway, 0o755);
            const asked: Array<boolean> = [];
            const result = yield* turnOnRemoteAccess({
              gateway,
              stateDir: "/s",
              askWebAppUrl: (refused) =>
                Effect.sync(() => {
                  asked.push(refused);
                  return answers.shift() ?? "";
                }),
            }).pipe(Effect.result);
            const read = (name: string) => fs.readFileString(path.join(dir, name));
            return { result, asked, read, order: (yield* read("order")).trim().split("\n") };
          });

        const fresh = yield* turnOn({}, [" ", "http://app.test", "https://app.test"]);
        assert.deepEqual(fresh.asked, [false, true, true]);
        assert.deepEqual(fresh.order, [
          "web-app-url",
          "web-app-url",
          "topic-prefix",
          "remote-enabled",
        ]);
        assert.equal(yield* fresh.read("web-app-url"), "https://app.test");
        assert.equal(yield* fresh.read("ntfy-url"), "https://ntfy.test/");

        const hosted = yield* turnOn({ "ntfy-url": "https://ntfy.f10code.app/" }, []);
        assert.deepEqual(hosted.asked, []);
        assert.equal(yield* hosted.read("web-app-url"), "https://app.f10code.app");
        assert.equal(yield* hosted.read("remote-enabled"), "true");

        const partly = yield* turnOn(
          { "topic-prefix": "mine", "web-app-url": "https://a.test" },
          [],
        );
        assert.deepEqual([partly.asked, partly.order], [[], ["remote-enabled"]]);

        const stopped = yield* turnOn({}, ["https://app.test"], "topic-prefix");
        assert.isTrue(Result.isFailure(stopped.result));
        if (Result.isFailure(stopped.result)) {
          assert.include(
            stopped.result.failure.message,
            "Set: web-app-url. Not set: topic-prefix, remote-enabled.",
          );
        }
        assert.equal(yield* stopped.read("remote-enabled"), "false");
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
    );

    it.effect("reads status from f10-gateway status --json", () =>
      Effect.gen(function* () {
        const stub = yield* stubGateway({ stdout: JSON.stringify(fixture.status), code: 0 });
        const status = yield* gatewayStatus({ gateway: stub.gateway, stateDir: "/s" });
        assert.deepEqual(yield* stub.argv, ["status", "--json", "--state", "/s"]);
        assert.equal(status.fence, "flatpak");
        assert.deepEqual(status.warnings, ["update_failed", "state_dropped", "node_crash_loop"]);
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
    );
  },
);
