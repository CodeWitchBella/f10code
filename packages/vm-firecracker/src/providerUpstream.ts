// oxlint-disable effecttsgo/node-builtin-import -- the proxy re-sends a guest's request from Node's HTTP server.
/** Where the provider routes send a guest's requests, with a credential of the host's. */
import type * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A host credential that Claude's route adds to the guest's API requests. It never reaches the guest. */
export type VmClaudeCredential =
  | { readonly type: "oauth"; readonly accessToken: string }
  | { readonly type: "apiKey"; readonly apiKey: string };

/** The same for Codex's route. */
export type VmCodexCredential =
  /** A ChatGPT login's access token, and the account it is for. */
  | { readonly type: "chatgpt"; readonly accessToken: string; readonly accountId?: string }
  | {
      readonly type: "openAiKey";
      readonly apiKey: string;
      readonly organization?: string;
      readonly project?: string;
    }
  /** A ChatGPT sign-in made for OpenAI's API. */
  | { readonly type: "openAiSharing"; readonly accessToken: string };

/** Why the host's login can't be used, for the thread's user. */
export interface VmRefusedCredential {
  readonly type: "refused";
  readonly message: string;
}

export interface VmProviderOrigin {
  readonly host: string;
  readonly port: number;
  /** The CA certificate (PEM) to trust instead of the system's. */
  readonly ca?: string;
}

/** Forwarding a guest's request to where the proxy sends it failed; the guest gets a 502. */
export class VmProxyUpstreamError extends Schema.TaggedError<VmProxyUpstreamError>()(
  "VmProxyUpstreamError",
  {
    upstream: Schema.Literals(["provider", "tunnel"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The VM proxy could not reach its ${this.upstream} upstream.`;
  }
}

/** HTTPS to one origin, on connections of its own. */
export const makeProviderUpstream = Effect.fnUntraced(function* (origin: VmProviderOrigin) {
  const agent = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new NodeHttps.Agent({
          keepAlive: true,
          ...(origin.ca === undefined ? {} : { ca: origin.ca }),
        }),
    ),
    (agent) => Effect.sync(() => agent.destroy()),
  );
  return {
    send: Effect.fn("VmProxy.sendToProvider")(function* (input: {
      readonly method: string;
      readonly path: string;
      readonly headers: NodeHttp.OutgoingHttpHeaders;
      readonly body: Buffer;
    }) {
      return yield* Effect.callback<NodeHttp.IncomingMessage, VmProxyUpstreamError>((resume) => {
        const upstream = NodeHttps.request(
          {
            host: origin.host,
            port: origin.port,
            method: input.method,
            path: input.path,
            headers: input.headers,
            agent,
          },
          (answer) => resume(Effect.succeed(answer)),
        );
        upstream.on("error", (cause) =>
          resume(Effect.fail(new VmProxyUpstreamError({ upstream: "provider", cause }))),
        );
        upstream.end(input.body);
        return Effect.sync(() => upstream.destroy());
      });
    }),
  };
});
