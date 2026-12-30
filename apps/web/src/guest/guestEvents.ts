import {
  type GuestRequestError,
  isGuestRequestError,
  readServerSentData,
} from "@t3tools/client-runtime/rtc/guest";

import type { GuestLinkSession } from "./guestSession";

const RETRY_LIMIT_MS = 30_000;
/** Without any of the thread. */
const OPENING_TIMEOUT_MS = 20_000;
/** The server sends a heartbeat every 20 s. */
const SILENCE_TIMEOUT_MS = 45_000;
const HEARTBEATS = /^(?:: ping\n\n)+$/;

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
 * that ends or goes silent is opened again, sooner after one that worked.
 */
export async function followGuestEvents(
  session: Pick<GuestLinkSession, "request" | "connected" | "check">,
  path: string,
  options: {
    readonly signal: AbortSignal;
    /** For the stream the page can't do without; see `GuestRequestInit`. */
    readonly urgent?: boolean;
    /** "live": from here on only news comes, so heartbeats are enough. "stop": ends it. */
    readonly onData: (data: string) => "live" | "stop" | void;
    /** Nothing comes although the page is connected; null when the server gave no reason. */
    readonly onTrouble: (error: GuestRequestError | null) => "stop" | void;
  },
): Promise<void> {
  const { signal } = options;
  for (let quiet = 0; !signal.aborted; quiet += 1) {
    if (quiet > 0) await sleep(Math.min(1_000 * 2 ** (quiet - 1), RETRY_LIMIT_MS), signal);
    if (signal.aborted) return;
    const attempt = new AbortController();
    const abort = () => attempt.abort(signal.reason);
    signal.addEventListener("abort", abort);
    let live = false;
    let silent = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expectMore = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          silent = true;
          attempt.abort(new DOMException("The stream went silent.", "TimeoutError"));
          session.check();
        },
        live ? SILENCE_TIMEOUT_MS : OPENING_TIMEOUT_MS,
      );
    };
    let refusal: GuestRequestError | null = null;
    try {
      await session.connected(attempt.signal);
      expectMore();
      const response = await session.request(path, {
        signal: attempt.signal,
        headers: { accept: "text/event-stream" },
        ...(options.urgent ? { urgent: true } : {}),
      });
      const received = (text: string) => {
        if (live || !HEARTBEATS.test(text)) expectMore();
      };
      for await (const data of readServerSentData(response, received)) {
        quiet = 0;
        const next = options.onData(data);
        if (next === "stop") return;
        if (next === "live" && !live) {
          live = true;
          expectMore();
        }
      }
    } catch (error) {
      if (isGuestRequestError(error)) refusal = error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
    if (signal.aborted) return;
    // One lost connection or busy moment passes by itself.
    if (silent || quiet > 0 || (refusal !== null && refusal.status !== 429)) {
      if (options.onTrouble(refusal) === "stop") return;
    }
  }
}
