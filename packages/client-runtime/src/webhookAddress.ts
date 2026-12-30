import type {
  ScheduledTaskWebhookAddress,
  ScheduledTaskWebhookEndpoint,
} from "@t3tools/contracts/scheduledTask";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export interface WebhookAddress {
  readonly address: string;
  readonly copyable: boolean;
  readonly note: string | null;
}

export const WEBHOOKS_OFF_LABEL = msg("Webhooks are off on this server");

/** For a saved webhook task without `webhook`: the server leaves it out for such a session. */
export const WEBHOOK_URL_HIDDEN_LABEL = msg(
  "This device can't see the webhook URL, because it isn't allowed to edit tasks.",
);

/** `server` is `ScheduledTaskListResult.webhookAddress`; undefined: the environment's own address. */
export function webhookAddress(
  endpoint: ScheduledTaskWebhookEndpoint,
  server: ScheduledTaskWebhookAddress | undefined,
  httpBaseUrl: string | null,
  resolve: M = mSource,
): WebhookAddress {
  if (server === null) {
    return {
      address: endpoint.path,
      copyable: false,
      note: resolve(
        msg(
          "Webhooks are off on this server, so nothing can call this task. Turn them on in Settings → Sharing & access on web or desktop.",
        ),
      ),
    };
  }
  if (server === "hidden") {
    return { address: endpoint.path, copyable: false, note: resolve(WEBHOOK_URL_HIDDEN_LABEL) };
  }
  if (server !== undefined) {
    const address = `${server.url.replace(/\/+$/, "")}${endpoint.path}`;
    if (server.public) return { address, copyable: true, note: null };
    return {
      address,
      copyable: true,
      note: isLocalLoopbackHost(new URL(address).hostname)
        ? resolve(
            msg(
              "Only the server's own computer can call this address. For other senders, set a public address in Settings → Sharing & access on web or desktop.",
            ),
          )
        : resolve(
            msg(
              "Only senders on the server's network can call this address, and the delivery isn't encrypted. For others, set a public address in Settings → Sharing & access on web or desktop.",
            ),
          ),
    };
  }
  if (httpBaseUrl === null) {
    return {
      address: endpoint.path,
      copyable: false,
      note: resolve(msg("This environment has no address to show yet.")),
    };
  }
  const url = new URL(endpoint.path, httpBaseUrl);
  return {
    address: url.href,
    copyable: true,
    note: isLocalLoopbackHost(url.hostname)
      ? resolve(msg("Only this computer can call this address."))
      : resolve(
          msg(
            "Works wherever this environment's address is reachable, for example over Tailscale or your own proxy.",
          ),
        ),
  };
}
