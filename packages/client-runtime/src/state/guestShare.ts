import {
  GuestShareCreateError,
  RtcAuthRequestError,
  type ServerConfig,
  type ThreadGuestShareSummary,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { type Msg, msg } from "gt-i18n";

import { errorDisplayMessage } from "../errors/index.ts";
import { RtcAuthUnavailable } from "../rtc/authClient.ts";

type Marked = string | Msg;

/**
 * Whether an environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 */
export function canShareWithGuest(
  permitted: boolean,
  config:
    | {
        readonly settings: Pick<ServerConfig["settings"], "guestSharingEnabled">;
      }
    | undefined,
) {
  return permitted && config?.settings.guestSharingEnabled === true;
}

/**
 * `remove-guest` ends everything the guest has. `clear-guest` does the same to a share that ended
 * by itself, where all that is left is the messages it still holds.
 */
export type GuestShareAction = "revoke-guest-link" | "remove-guest" | "clear-guest";

export interface GuestShareView {
  /**
   * `open`: a link nobody has used, as far as the thread knows. `joined`: a guest is in. `ended`:
   * its time is up, and only messages that wait for the owner keep it on the thread.
   */
  readonly status: "open" | "joined" | "ended";
  /** Another browser can still join. */
  readonly linkOpen: boolean;
  /** Null until a browser gave one, also while a browser without a name is in. */
  readonly guestName: string | null;
  /** What applies now, for whoever may change the thread. */
  readonly actions: ReadonlyArray<GuestShareAction>;
}

export function guestShareView(
  share: Pick<ThreadGuestShareSummary, "linkOpen" | "expiresAt" | "guestName"> | null | undefined,
  now: number,
): GuestShareView | null {
  if (share == null) return null;
  const { guestName } = share;
  if (now >= Date.parse(share.expiresAt)) {
    return { status: "ended", linkOpen: false, guestName, actions: ["clear-guest"] };
  }
  // A closed link that nobody used takes the share with it, so someone is in without a name.
  return guestName !== null || !share.linkOpen
    ? {
        status: "joined",
        linkOpen: share.linkOpen,
        guestName,
        actions: share.linkOpen ? ["revoke-guest-link", "remove-guest"] : ["remove-guest"],
      }
    : { status: "open", linkOpen: true, guestName, actions: ["revoke-guest-link"] };
}

/** The state of a share in one short line, as a label or for a screen reader. */
export function guestShareLabel({ status, linkOpen, guestName }: GuestShareView): Marked {
  switch (status) {
    case "ended":
      return msg("Guest access ended");
    case "open":
      return msg("Guest link open");
    case "joined":
      if (guestName === null) return msg("Guest joined, no name yet");
      return linkOpen
        ? msg`${{ guestName }} is a guest, link open`
        : msg`${{ guestName }} is a guest`;
  }
}

export const GUEST_SHARE_ACTION_LABELS: Record<GuestShareAction, string> = {
  "revoke-guest-link": msg("Revoke guest link"),
  "remove-guest": msg("Remove guest…"),
  "clear-guest": msg("Clear ended guest link…"),
};

/**
 * What to ask before an action that can't be undone, one line each. Null for closing only the
 * link: the guest stays in, and a new link replaces the old one.
 */
export function guestShareQuestion(
  action: GuestShareAction,
  input: { readonly guestName: string | null; readonly waitingMessages: number },
): ReadonlyArray<Marked> | null {
  const { guestName, waitingMessages } = input;
  const dropped =
    waitingMessages > 0
      ? [msg("Messages that still wait for you are deleted, with their files.")]
      : [];
  switch (action) {
    case "revoke-guest-link":
      return null;
    case "remove-guest":
      return [
        guestName === null
          ? msg("Remove the guest from this thread?")
          : msg`Remove ${{ guestName }} from this thread?`,
        msg(
          "Access ends at once in every browser they joined from, and the link stops working. They need a new link to come back.",
        ),
        ...dropped,
      ];
    case "clear-guest":
      return [msg("Clear the ended guest link from this thread?"), ...dropped];
  }
}

/** Where to fix what stopped a new link: the Labs switch, or the page of remote access and guests. */
export type GuestShareSetup = "labs" | "access";

export interface GuestShareCreateFailure {
  readonly message: Marked;
  readonly setup?: GuestShareSetup;
}

const isRefusedByGateway = Schema.is(RtcAuthRequestError);
const isGatewayUnavailable = Schema.is(RtcAuthUnavailable);
const isRefusedByServer = Schema.is(GuestShareCreateError);

const TOO_OLD = msg(
  "This environment is too old for guest links. Update F10 Code on its computer, then try again.",
);
const TRY_AGAIN = msg("The environment can't create a guest link right now. Try again.");

function gatewayRefusal(error: RtcAuthRequestError): GuestShareCreateFailure {
  switch (error.code) {
    case "busy":
      return {
        message: msg(
          "Too many guest links are open here, at most 16 can be. Revoke one you no longer need, then try again.",
        ),
        setup: "access",
      };
    case "state_unsaved":
      return {
        message: msg(
          "The environment could not save the guest link, so it was not created. Its disk may be full: free up space there, then try again.",
        ),
      };
    case "forbidden":
      return { message: msg("This device isn't allowed to create guest links.") };
    case "policy":
      return { message: msg("Your organization's policy doesn't allow guest links.") };
    case "unknown_op":
      return { message: TOO_OLD };
    case "unavailable":
      if (error.detail === "the server is too old for guest links") return { message: TOO_OLD };
      if (error.detail?.startsWith("remote access is not set up") || error.detail === "web app URL")
        return {
          message: msg(
            "Guests join over end-to-end encrypted connections, which this environment hasn't set up yet. Turn them on in Settings, then try again.",
          ),
          setup: "access",
        };
      return { message: TRY_AGAIN };
    default:
      return { message: TRY_AGAIN };
  }
}

/** Why `createGuestShare` failed, in words the owner can act on. */
export function guestShareCreateFailure(error: unknown): GuestShareCreateFailure {
  if (isRefusedByGateway(error)) return gatewayRefusal(error);
  if (isGatewayUnavailable(error)) {
    return error.reason === "no_gateway"
      ? {
          message: msg(
            "Guest links need an environment that is reached end-to-end encrypted, and this one is connected directly.",
          ),
        }
      : { message: msg("Could not reach the environment. Check the connection and try again.") };
  }
  if (isRefusedByServer(error)) {
    switch (error.reason) {
      case "disabled":
        return {
          message: msg(
            "Guest links are off for this environment. Turn them on in Settings > Labs.",
          ),
          setup: "labs",
        };
      case "link_unavailable":
      case "link_used":
        return {
          message: msg("The new link closed before the thread could use it. Create another one."),
        };
      case "changed":
        return {
          message: msg("Someone replaced this link while it was being created. Try again."),
        };
      case "thread_unavailable":
        return {
          message: msg(
            "This thread can't be shared now. It may be archived, or a guest's messages still wait for you.",
          ),
        };
      case "read_failed":
        return { message: TRY_AGAIN };
    }
  }
  return { message: errorDisplayMessage(error) ?? TRY_AGAIN };
}
