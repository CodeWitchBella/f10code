// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reads the fixture the gateway's Rust tests read too.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { RtcCreatePairingLinkResult, RtcGatewayStatus } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

import * as ProcessRunner from "../processRunner.ts";
import { formatGatewayPairOutput, gatewayStatus, pairThroughGateway } from "./gatewayCli.ts";

const fixture = JSON.parse(
  NodeFS.readFileSync(
    new URL("../../../../nix/f10-rtc-native/gateway/tests/fixtures/cli-json.json", import.meta.url),
    "utf8",
  ),
) as { readonly pair: unknown; readonly status: unknown };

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
        const stub = yield* stubGateway({ stdout: JSON.stringify(fixture.pair), code: 0 });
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
          link: { ...link, url: `${link.url}\u001b[2J` },
          renderQr: (url) => `[qr ${url}]`,
        });
        assert.notMatch(output, /[\u001b\u202e]/);
        assert.include(output, "Pairing with box[8m (end-to-end encrypted).");
        assert.include(output, "[qr https://app.example/#f10pair=v1.AAAA[2J]");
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
        assert.include(fresh.shown, "\n  GATEWAY config set web-app-url '<your web app URL>'\n");
        assert.include(fresh.shown, "\n  GATEWAY config set remote-enabled true\n");
        assert.notInclude(fresh.shown, "config set ntfy-url");
        assert.include(fresh.shown, "servers the F10 team runs");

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

    it.effect("reads status from f10-gateway status --json", () =>
      Effect.gen(function* () {
        const stub = yield* stubGateway({ stdout: JSON.stringify(fixture.status), code: 0 });
        const status = yield* gatewayStatus({ gateway: stub.gateway, stateDir: "/s" });
        assert.deepEqual(yield* stub.argv, ["status", "--json", "--state", "/s"]);
        assert.equal(status.fence, "flatpak");
        assert.deepEqual(status.warnings, ["update_pending", "state_dropped", "node_crash_loop"]);
      }).pipe(Effect.scoped, Effect.provide(ProcessRunner.layer)),
    );
  },
);
