import {
  applyCommandOutputFrame,
  EMPTY_COMMAND_OUTPUT,
} from "@t3tools/client-runtime/state/command-output";
import {
  GUEST_COMMAND_OUTPUT_ROUTE,
  GUEST_ITEM_ROUTE,
  GUEST_SHARE_PARAM,
} from "@t3tools/contracts/guestShare";
import {
  OrchestrationV2CommandOutputFrame,
  OrchestrationV2GetTurnItemResult,
} from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { MarkedText, translatableMessage } from "@t3tools/client-runtime/errors";
import { isGuestRequestError } from "@t3tools/client-runtime/rtc/guest";

import { followGuestEvents } from "../../guest/guestEvents";
import type { GuestLinkSession } from "../../guest/guestSession";
import type { TurnItemSource } from "../chat/timelineRowContext";

/**
 * Outputs followed at once. Each holds one of the 16 requests a guest connection may keep open, so
 * without a limit enough expanded commands would leave none for messages and files.
 */
const OPEN_OUTPUTS = 8;

/** What an expanded guest row says when it cannot read the item. */
class GuestItemReadError extends Schema.TaggedError<GuestItemReadError>()("GuestItemReadError", {
  message: Schema.String,
  i18nMessage: MarkedText,
}) {}

const decodeDetail = Schema.decodeUnknownSync(Schema.toCodecJson(OrchestrationV2GetTurnItemResult));
const decodeFrame = Schema.decodeUnknownOption(
  Schema.fromJsonString(OrchestrationV2CommandOutputFrame),
);

/** Expanded rows on the guest page read through the guest routes. */
export function guestTurnItemSource(
  session: Pick<GuestLinkSession, "request" | "connected" | "check" | "shareId">,
): TurnItemSource {
  const itemUrl = (route: string, itemId: string) =>
    `${route}?${GUEST_SHARE_PARAM}=${encodeURIComponent(session.shareId)}&item=${encodeURIComponent(itemId)}`;

  /** `item` is null when the thread no longer has the item, or the share ended. */
  const fetchDetail = async (itemId: string): Promise<OrchestrationV2GetTurnItemResult> => {
    try {
      return decodeDetail(await (await session.request(itemUrl(GUEST_ITEM_ROUTE, itemId))).json());
    } catch (error) {
      if (isGuestRequestError(error) && error.status === 403) return { item: null };
      throw error;
    }
  };

  // Keys are JSON so an item id can never run into the next part.
  const detailAtom = Atom.family((key: string) => {
    const [itemId] = JSON.parse(key) as [string, string];
    return Atom.make(
      Effect.tryPromise({
        try: () => fetchDetail(itemId),
        catch: () => new GuestItemReadError(translatableMessage(msg("Could not load this item."))),
      }),
    );
  });

  const outputs = Semaphore.makeUnsafe(OPEN_OUTPUTS);
  /** Ends after the frame of a settled command. */
  const commandOutputAtom = Atom.family((itemId: string) => {
    const frames = Stream.callback<OrchestrationV2CommandOutputFrame, GuestItemReadError>((queue) =>
      outputs.withPermit(
        Effect.promise((signal) =>
          followGuestEvents(session, itemUrl(GUEST_COMMAND_OUTPUT_ROUTE, itemId), {
            signal,
            onData: (data) => {
              const frame = decodeFrame(data);
              if (Option.isNone(frame)) return;
              Queue.offerUnsafe(queue, frame.value);
              if (frame.value.running) return;
              Queue.endUnsafe(queue);
              return "stop";
            },
            onTrouble: (error) => {
              if (error === null || error.status === 429) return;
              Queue.failCauseUnsafe(
                queue,
                Cause.fail(
                  new GuestItemReadError(
                    translatableMessage(msg("Output is no longer available.")),
                  ),
                ),
              );
              return "stop";
            },
          }),
        ),
      ),
    );
    // `scan` emits its seed first; skipping it keeps the row "loading" until the first frame.
    return Atom.make(
      frames.pipe(
        Stream.scan(() => EMPTY_COMMAND_OUTPUT, applyCommandOutputFrame),
        Stream.filter((view) => view !== EMPTY_COMMAND_OUTPUT),
      ),
    );
  });

  return {
    detail: ({ itemId, revision }) => detailAtom(JSON.stringify([itemId, revision])),
    commandOutput: ({ itemId }) => commandOutputAtom(itemId),
  };
}
