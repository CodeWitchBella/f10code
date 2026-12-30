import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { BrokerHostReport } from "./vmBroker.ts";

const FakeBrokerRequest = Schema.Record(Schema.String, Schema.Unknown);
export type FakeBrokerRequest = typeof FakeBrokerRequest.Type;
const decodeRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(FakeBrokerRequest));

export interface FakeBrokerConnection {
  readonly send: (line: object) => Effect.Effect<void>;
  /** Done once the client hangs up. */
  readonly closed: Deferred.Deferred<void>;
}

/**
 * A host VM broker on a unix socket: says hello, reads one request line, records it, and lets
 * `answer` reply. The connection closes when `answer` returns, so a watch's answer waits.
 */
export const fakeBroker = Effect.fnUntraced(function* (
  answer: (request: FakeBrokerRequest, connection: FakeBrokerConnection) => Effect.Effect<void>,
  options: { readonly protocol?: number; readonly socket?: string } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const socket =
    options.socket ??
    path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t3-vm-broker-" }), "f10-vm-broker.sock");
  const requests: Array<FakeBrokerRequest> = [];
  const decoder = new TextDecoder();
  const server = yield* NodeSocketServer.make({ path: socket });
  yield* server
    .run((connection) =>
      Effect.gen(function* () {
        const writer = yield* connection.writer;
        const reader = yield* connection.reader;
        const send = (line: object) =>
          writer.write(`${JSON.stringify(line)}\n`).pipe(Effect.ignore);
        yield* send({ type: "hello", protocol: options.protocol ?? 1 });
        let text = "";
        while (!text.includes("\n")) {
          for (const chunk of yield* reader.pull) {
            text += typeof chunk === "string" ? chunk : decoder.decode(chunk);
          }
        }
        const request = yield* decodeRequest(text.slice(0, text.indexOf("\n")));
        requests.push(request);
        const closed = yield* Deferred.make<void>();
        yield* reader.pull.pipe(
          Effect.forever,
          Effect.ensuring(Deferred.succeed(closed, undefined)),
          Effect.ignore,
          Effect.forkScoped,
        );
        yield* answer(request, { send, closed });
      }).pipe(Effect.scoped, Effect.ignore),
    )
    .pipe(Effect.ignore, Effect.forkScoped);
  return { socket, requests };
});

/** A broker's `probe` answer: a host where `probe` is what the Flatpak's launcher prints. */
export const hostReport = (
  probe: object,
  overrides: Partial<BrokerHostReport> = {},
): BrokerHostReport => ({
  type: "host",
  kvm: true,
  userManager: true,
  subidRanges: [{ start: 524_288, count: 65_536 }],
  appLauncher: { type: "exited", code: 0, stdout: `${JSON.stringify(probe)}\n` },
  systemLauncher: null,
  ...overrides,
});
