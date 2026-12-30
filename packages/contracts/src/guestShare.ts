import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ChatAttachment } from "./chatAttachment.ts";
import {
  GuestMessageId,
  GuestShareId,
  IsoDateTime,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { RtcGuestShareId } from "./rtc.ts";

/**
 * A guest share lets one guest, in a few browsers, watch a thread and propose messages the owner
 * must send or dismiss. f10-gateway makes the link, pairs each browser and says which share a
 * session belongs to; the thread projection says which thread the share is, and holds no secret.
 */
export const GUEST_MESSAGE_MAX_LENGTH = 4_000;
export const GUEST_NAME_MAX_LENGTH = 40;
export const GUEST_PENDING_MESSAGE_LIMIT = 3;
/** Resolved messages kept so the guest can see what happened to what they sent. */
export const GUEST_RESOLVED_MESSAGE_LIMIT = 20;
/** Files a guest can attach to one message, and their total size. */
export const GUEST_MESSAGE_MAX_ATTACHMENTS = 4;
export const GUEST_MESSAGE_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Total size of the files in a share's waiting messages, so a guest cannot fill the disk. */
export const GUEST_PENDING_ATTACHMENT_BYTES_LIMIT = 20 * 1024 * 1024;

export const ThreadGuestMessageStatus = Schema.Literals(["pending", "sent", "dismissed"]);
export type ThreadGuestMessageStatus = typeof ThreadGuestMessageStatus.Type;

export const ThreadGuestMessage = Schema.Struct({
  id: GuestMessageId,
  text: Schema.String,
  status: ThreadGuestMessageStatus,
  submittedAt: IsoDateTime,
  /** The thread's attachments, deleted if the message is dismissed. Absent on older messages. */
  attachments: Schema.optional(Schema.Array(ChatAttachment)),
});
export type ThreadGuestMessage = typeof ThreadGuestMessage.Type;

/**
 * Past `expiresAt` a share has ended for its guest, and is kept only while messages wait for the
 * owner to send or dismiss them.
 */
export const ThreadGuestShare = Schema.Struct({
  id: GuestShareId,
  /**
   * Whether another browser can still join. Absent on shares older than f10-gateway's guest links,
   * which no browser can open.
   */
  linkOpen: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Unused, but always written: versions up to 0.1.17 require it, and after a downgrade one share
   * without it would keep their whole thread list from loading.
   */
  host: Schema.optional(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  /** Set once, by the first browser that gives one. */
  guestName: Schema.NullOr(TrimmedNonEmptyString),
  messages: Schema.Array(ThreadGuestMessage),
});
export type ThreadGuestShare = typeof ThreadGuestShare.Type;

/** What a thread list shows of a share. */
export const ThreadGuestShareSummary = Schema.Struct({
  id: GuestShareId,
  linkOpen: Schema.Boolean,
  expiresAt: IsoDateTime,
  guestName: Schema.NullOr(TrimmedNonEmptyString),
});
export type ThreadGuestShareSummary = typeof ThreadGuestShareSummary.Type;

export const threadGuestShareSummary = (share: ThreadGuestShare): ThreadGuestShareSummary => ({
  id: share.id,
  linkOpen: share.linkOpen,
  expiresAt: share.expiresAt,
  guestName: share.guestName,
});

export const pendingGuestMessageCount = (share: ThreadGuestShare | null | undefined): number =>
  share?.messages.filter((message) => message.status === "pending").length ?? 0;

/** Gives a guest that `guest.create` made on the gateway its thread. The URL stays with the client. */
export const GuestShareCreateInput = Schema.Struct({
  threadId: ThreadId,
  shareId: RtcGuestShareId,
});
export type GuestShareCreateInput = typeof GuestShareCreateInput.Type;

export const GuestShareCreateResult = Schema.Struct({
  share: ThreadGuestShare,
});
export type GuestShareCreateResult = typeof GuestShareCreateResult.Type;

const GUEST_SHARE_CREATE_MESSAGES = {
  disabled: "Guest links are off. Turn them on in Settings > Labs.",
  link_unavailable: "This guest link is not open. Create a new one.",
  link_used: "This guest link was already given to a thread. Create a new one.",
  thread_unavailable: "This thread cannot be shared.",
  read_failed: "Failed to read the shared thread.",
  changed: "The guest link changed while it was being created.",
} as const;

export class GuestShareCreateError extends Schema.TaggedError<GuestShareCreateError>()(
  "GuestShareCreateError",
  {
    reason: Schema.Literals([
      "disabled",
      // The gateway doesn't list the share, or its link is closed or expired.
      "link_unavailable",
      // A thread has the share, or had it.
      "link_used",
      "thread_unavailable",
      "read_failed",
      "changed",
    ]),
  },
) {
  override get message(): string {
    return GUEST_SHARE_CREATE_MESSAGES[this.reason];
  }
}

// The name lands in the agent's attribution line, so it must stay one plain line, and the owner
// reads it, so direction overrides cannot make it look like another name.
const NAME_BREAKING_CHARACTER = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

export const GuestRedeemRequest = Schema.Struct({
  name: TrimmedNonEmptyString.check(
    Schema.isMaxLength(GUEST_NAME_MAX_LENGTH),
    Schema.makeFilter((name) => !NAME_BREAKING_CHARACTER.test(name), {
      description: "a single line of text",
    }),
  ),
});
export type GuestRedeemRequest = typeof GuestRedeemRequest.Type;

/**
 * What `GET /session` and `POST /redeem` answer. Every other guest route refuses with `unnamed`
 * until a browser of the guest has given a name.
 */
export const GuestSession = Schema.Struct({
  shareId: GuestShareId,
  guestName: Schema.NullOr(TrimmedNonEmptyString),
  expiresAt: IsoDateTime,
});
export type GuestSession = typeof GuestSession.Type;

/**
 * The fields of a guest message. The page posts them as multipart form data, with each file as a
 * `file` part; text can be empty when files are attached.
 */
export const GuestSubmitRequest = Schema.Struct({
  /** The share the page shows, so a message from a page for a replaced link is refused instead
      of reaching the new one. */
  shareId: GuestShareId,
  text: TrimmedString.check(Schema.isMaxLength(GUEST_MESSAGE_MAX_LENGTH)),
});
export type GuestSubmitRequest = typeof GuestSubmitRequest.Type;

/** Served only on a guest's "http" channel, as the share of its session. */
export const GUEST_ROUTE_PREFIX = "/api/guest";
/**
 * Optional on every guest route: the share the page shows. It selects nothing; a request that
 * names another share than its session's is refused.
 */
export const GUEST_SHARE_PARAM = "share";

/** One item of the shared thread, as an expanded row loads it: `?share=<share id>&item=<id>`. */
export const GUEST_ITEM_ROUTE = `${GUEST_ROUTE_PREFIX}/item`;
/**
 * Older turns of the shared thread, as the owner's "Load earlier turns" pages them:
 * `?share=<share id>&cursor=<history cursor>`.
 */
export const GUEST_HISTORY_ROUTE = `${GUEST_ROUTE_PREFIX}/history`;
/** Server-sent output frames of one command in the shared thread: `?share=<share id>&item=<id>`. */
export const GUEST_COMMAND_OUTPUT_ROUTE = `${GUEST_ROUTE_PREFIX}/command-output`;
/**
 * A file in the shared thread or a guest's waiting message: `?share=<share id>&id=<attachment id>`.
 * Images load inline; other files download.
 */
export const GUEST_ATTACHMENT_ROUTE = `${GUEST_ROUTE_PREFIX}/attachment`;
/**
 * An image file on the host that an agent message in the shared thread embeds:
 * `?share=<share id>&path=<absolute path>`.
 */
export const GUEST_MEDIA_ROUTE = `${GUEST_ROUTE_PREFIX}/media`;
