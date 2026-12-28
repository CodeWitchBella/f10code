import {
  type GuestRequestError,
  isGuestRequestError,
  readServerSentData,
} from "@t3tools/client-runtime/rtc/guest";

import type { GuestLinkSession } from "./guestSession";

const RETRY_LIMIT_MS = 30_000;

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

/**
 * Follows a server-sent event stream as `EventSource` would, over the guest's connection: a stream
 * that ends is opened again, sooner after one that worked. Stops when a callback returns "stop".
 */
export async function followGuestEvents(
  session: Pick<GuestLinkSession, "request">,
  path: string,
  options: {
    readonly signal: AbortSignal;
    readonly onData: (data: string) => "stop" | void;
    /** Only refusals; a lost connection or a full server passes by itself. */
    readonly onRefused: (error: GuestRequestError) => "stop" | void;
  },
): Promise<void> {
  const { signal } = options;
  for (let quiet = 0; !signal.aborted; quiet += 1) {
    if (quiet > 0) await sleep(Math.min(1_000 * 2 ** (quiet - 1), RETRY_LIMIT_MS), signal);
    if (signal.aborted) return;
    try {
      const response = await session.request(path, {
        signal,
        headers: { accept: "text/event-stream" },
      });
      for await (const data of readServerSentData(response)) {
        quiet = 0;
        if (options.onData(data) === "stop") return;
      }
    } catch (error) {
      if (signal.aborted) return;
      if (!isGuestRequestError(error) || error.status === 429) continue;
      if (options.onRefused(error) === "stop") return;
    }
  }
}
