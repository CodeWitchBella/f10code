import { type EnvironmentId, GuestShareId } from "@t3tools/contracts/baseSchemas";
import { GuestShareCreateError, type ThreadGuestShareSummary } from "@t3tools/contracts/guestShare";
import { RtcAuthRequestError } from "@t3tools/contracts/rtcAuth";
import type { ServerConfig } from "@t3tools/contracts/server";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as Schema from "effect/Schema";
import { type M, type Msg, msg, part, plural } from "gt-i18n";

import { type ClockStore, serverDeadlineStore, toServerClock } from "../clock.ts";
import { errorDisplayMessage } from "../errors/index.ts";
import { RtcAuthUnavailable } from "../rtc/authClient.ts";
import type { EnvironmentThreadShell } from "./models.ts";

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

/** Guest links are off in Labs, which keeps every guest and link but shows them nothing meanwhile. */
export const guestSharingPaused = (config: Parameters<typeof canShareWithGuest>[1]) =>
  config?.settings.guestSharingEnabled === false;

/**
 * `remove-guest` ends everything the guest has. `clear-guest` does the same to a share that ended
 * by itself, where all that is left is the messages it still holds.
 */
export type GuestShareAction = "revoke-guest-link" | "remove-guest" | "clear-guest";

export interface GuestShareView {
  /** The share this describes. An action on it names it, so a share that replaced it stays. */
  readonly shareId: GuestShareId;
  /**
   * `open`: a link nobody has used, as far as the thread knows. `joined`: a guest is in. `closed`:
   * a link that was revoked before anyone gave a name, until the gateway confirms that nobody is
   * in. `ended`: its time is up, and only messages that wait for the owner keep it on the thread.
   */
  readonly status: "open" | "joined" | "closed" | "ended";
  /** Another browser can still join. */
  readonly linkOpen: boolean;
  /** Null until a browser gave one, also while a browser without a name is in. */
  readonly guestName: string | null;
  /** What applies now, for whoever may change the thread. */
  readonly actions: ReadonlyArray<GuestShareAction>;
}

type Share = ThreadGuestShareSummary | null | undefined;

/** The same day the guest's own page allows a device's clock to be wrong. */
const UNREAD_CLOCK_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a share's time is up, for `useSyncExternalStore`. The environment ends it by its own
 * clock. This device's can be hours off, and must not hide a guest who is still in, also while
 * the environment hasn't been reached yet and its threads come from the cache.
 */
export const guestShareEnded = (
  environmentId: EnvironmentId | null,
  share: Share,
): ClockStore<boolean> =>
  serverDeadlineStore(
    environmentId,
    share == null ? null : Date.parse(share.expiresAt),
    UNREAD_CLOCK_GRACE_MS,
  );

/** What a share is, given the state of `guestShareEnded`. */
export function guestShareView(share: Share, ended: boolean): GuestShareView | null {
  if (share == null) return null;
  const { id: shareId, guestName, linkOpen } = share;
  if (ended) {
    return { shareId, status: "ended", linkOpen: false, guestName, actions: ["clear-guest"] };
  }
  if (guestName !== null) {
    return {
      shareId,
      status: "joined",
      linkOpen,
      guestName,
      actions: linkOpen ? ["revoke-guest-link", "remove-guest"] : ["remove-guest"],
    };
  }
  return linkOpen
    ? { shareId, status: "open", linkOpen, guestName, actions: ["revoke-guest-link"] }
    : { shareId, status: "closed", linkOpen, guestName, actions: ["remove-guest"] };
}

/** `guestShareView` as of now, for a menu that opens or an action that runs. */
export const readGuestShareView = (environmentId: EnvironmentId, share: Share) =>
  guestShareView(share, guestShareEnded(environmentId, share).getSnapshot());

/**
 * Whether an action the user chose from a menu still means what it said there. The share may have
 * ended or been replaced while the menu was open, and then the action would hit someone else.
 */
export const guestShareActionApplies = (
  action: GuestShareAction,
  shownShareId: GuestShareId,
  current: GuestShareView | null,
) => current?.shareId === shownShareId && current.actions.includes(action);

/** The state of a share in one short line, as a label or for a screen reader. */
export function guestShareLabel({ status, linkOpen, guestName }: GuestShareView): Marked {
  if (status === "ended") return msg("Guest access ended");
  if (guestName === null) return linkOpen ? msg("Guest link open") : msg("Guest link closed");
  return linkOpen ? msg`${{ guestName }} is a guest, link open` : msg`${{ guestName }} is a guest`;
}

export const GUEST_SHARE_ACTION_LABELS: Record<GuestShareAction, string> = {
  "revoke-guest-link": msg("Revoke guest link"),
  "remove-guest": msg("Remove guest…"),
  "clear-guest": msg("Clear ended guest link…"),
};

/** The button that agrees to `guestShareQuestion`, where a dialog names it. */
export const GUEST_SHARE_CONFIRM_LABELS: Record<GuestShareAction, string> = {
  "revoke-guest-link": msg("Revoke guest link"),
  "remove-guest": msg("Remove guest"),
  "clear-guest": msg("Clear guest link"),
};

/** An action as a menu item's id. It carries the share that the menu showed. */
export const guestShareActionId = (action: GuestShareAction, shownShareId: GuestShareId) =>
  `${action}:${shownShareId}`;

/** What a chosen menu item's id asks for; null when it is another kind of item. */
export function parseGuestShareActionId(
  id: string,
): { readonly action: GuestShareAction; readonly shownShareId: GuestShareId } | null {
  for (const action of ["revoke-guest-link", "remove-guest", "clear-guest"] as const) {
    if (id.startsWith(`${action}:`)) {
      return { action, shownShareId: GuestShareId.make(id.slice(action.length + 1)) };
    }
  }
  return null;
}

/** How long a share still has, by its environment's clock. `clientNowMs` is this device's. */
export function guestShareExpiresIn(
  environmentId: EnvironmentId,
  expiresAtMs: number,
  clientNowMs: number,
  resolve: M,
): string {
  const leftMs = expiresAtMs - toServerClock(environmentId, clientNowMs);
  return leftMs <= 0
    ? resolve(msg("Expired"))
    : resolve(msg`Expires in ${{ duration: formatDuration(leftMs, resolve) }}`);
}

const MESSAGES_GO = msg("Guest messages that still wait for you are deleted, with their files.");

/**
 * What to ask before an action that can't be undone, one line each. Null for closing only the
 * link: the guest stays in, and a new link replaces the old one.
 */
export function guestShareQuestion(
  action: GuestShareAction,
  input: { readonly guestName: string | null; readonly waitingMessages: number },
): ReadonlyArray<Marked> | null {
  const { guestName, waitingMessages } = input;
  const dropped = waitingMessages > 0 ? [MESSAGES_GO] : [];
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

export type GuestThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "lineage" | "guestShare" | "pendingGuestMessageCount"
>;

/**
 * What archiving or deleting `targets` takes from their guests, one line each. Null when there is
 * nothing to lose. Otherwise ask first, also where the user turned that question off: unarchiving
 * brings none of it back. `threads` is every thread the client has, as side chats go with their
 * parent.
 */
export function guestAccessLoss(
  action: "archive" | "delete",
  targets: ReadonlyArray<GuestThread>,
  threads: ReadonlyArray<GuestThread>,
): ReadonlyArray<Marked> | null {
  const key = (environmentId: EnvironmentId, threadId: string) => `${environmentId}:${threadId}`;
  const targetKeys = new Set(targets.map((thread) => key(thread.environmentId, thread.id)));
  const affected = [
    ...targets,
    ...threads.filter(
      ({ id, environmentId, lineage }) =>
        lineage.sideChat === true &&
        lineage.parentThreadId !== null &&
        targetKeys.has(key(environmentId, lineage.parentThreadId)) &&
        !targetKeys.has(key(environmentId, id)),
    ),
  ];
  const live = affected.flatMap((thread) => {
    const view = readGuestShareView(thread.environmentId, thread.guestShare);
    return view === null || view.status === "ended" ? [] : [view];
  });
  const messagesWait = affected.some((thread) => (thread.pendingGuestMessageCount ?? 0) > 0);
  if (live.length === 0 && !messagesWait) return null;
  const count = live.length;
  const guestName = live[0]?.guestName ?? null;
  return [
    ...(count === 0
      ? []
      : targets.length > 1 || count > 1
        ? [
            msg`${plural(
              { count },
              {
                one: part`${{ count }} of these threads is shared with a guest. Access ends at once, and the guest link stops working.`,
                other: part`${{ count }} of these threads are shared with guests. Access ends at once, and the guest links stop working.`,
              },
            )}`,
          ]
        : guestName === null
          ? [
              msg(
                "Its guest link stops working, and anyone who joined with it loses access at once.",
              ),
            ]
          : [
              msg`${{ guestName }} loses access at once in every browser, and the guest link stops working.`,
            ]),
    ...(messagesWait ? [MESSAGES_GO] : []),
    ...(action === "archive" ? [msg("Unarchiving doesn't bring this back.")] : []),
  ];
}

/**
 * What a folded list says of the shares inside it, for `useSyncExternalStore`: `joined` when a
 * guest is in one of them, `open` when only links are open, else null.
 */
export function guestSharesInside(
  threads: ReadonlyArray<Pick<GuestThread, "environmentId" | "guestShare">>,
): ClockStore<"joined" | "open" | null> {
  const shares = threads.flatMap(({ environmentId, guestShare }) =>
    guestShare == null
      ? []
      : [{ share: guestShare, ended: guestShareEnded(environmentId, guestShare) }],
  );
  return {
    subscribe: (listener) => {
      const unsubscribes = shares.map(({ ended }) => ended.subscribe(listener));
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    getSnapshot: () => {
      const states = shares.map(
        ({ share, ended }) => guestShareView(share, ended.getSnapshot())?.status,
      );
      return states.includes("joined") ? "joined" : states.includes("open") ? "open" : null;
    },
  };
}

/**
 * Whether a link that was just made still lets someone in. `waiting`: the thread's list entry
 * doesn't have it yet, unless it was `seen` there before.
 */
export function createdGuestLinkState(
  link: { readonly shareId: GuestShareId; readonly seen: boolean },
  current: GuestShareView | null,
): "waiting" | "open" | "ended" {
  if (current?.shareId === link.shareId) return current.linkOpen ? "open" : "ended";
  return link.seen ? "ended" : "waiting";
}

export const CREATED_GUEST_LINK_ENDED = msg(
  "This link no longer works: it was revoked or replaced, or its thread is gone.",
);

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
