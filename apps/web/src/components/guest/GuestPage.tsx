import { APP_BASE_NAME, APP_DISPLAY_NAME } from "~/branding";
import { useBroadcastModeEnabled } from "~/hooks/useBroadcastMode";
import { GuestMessageId } from "@t3tools/contracts/baseSchemas";
import {
  GUEST_MESSAGE_MAX_LENGTH,
  GUEST_HISTORY_ROUTE,
  GUEST_NAME_MAX_LENGTH,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  type ThreadGuestMessage,
  type ThreadGuestMessageStatus,
} from "@t3tools/contracts/guestShare";
import type { GuestShareView, GuestThreadModel } from "@t3tools/contracts/guestStream";
import {
  OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isGuestRequestError } from "@t3tools/client-runtime/rtc/guest";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import {
  EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET,
  nextEarlierHistoryContinuationBudget,
} from "@t3tools/client-runtime/state/thread-history-merge";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { ArrowUpIcon, PaperclipIcon, WifiOffIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { getMessages, msg, T, useGT, useMessages, type Msg } from "gt-react";

import { followGuestEvents } from "~/guest/guestEvents";
import { asBytes, makeGuestMedia, readGuestFile } from "~/guest/guestFiles";
import type { GuestLinkSession, GuestSessionState, GuestTrouble } from "~/guest/guestSession";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { markdownProseDirection, textDirection } from "~/textDirection";
import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { GuestMessageAttachments } from "../chat/GuestMessageAttachments";
import { HostImageUrlContext } from "../chat/hostImageUrl";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { GuestMessageName, guestBubbleClassName } from "../chat/guestMessageStyle";
import type { MessagesTimelineHistoryControls } from "../chat/MessagesTimeline";
import { ReadOnlyThreadTimeline } from "../chat/ReadOnlyThreadTimeline";
import { OwnerMessageAuthorContext } from "../chat/TimelineRowParts";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getDisplayModelName, getTriggerDisplayModelName } from "../chat/providerIconUtils";
import type { TimelineRow } from "../chat/timelineRowContext";
import { ConfirmDialogHost } from "../ConfirmDialogHost";
import { PageMediaContext } from "../media/pageMedia";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { focusHeading, StandalonePage, StandalonePageHeader } from "../ui/standalone-page";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  applyGuestStreamEvent,
  formatGuestExpiry,
  guestAttachmentUrl,
  guestMediaUrl,
  createGuestAttachmentUrls,
  guestFilesProblem,
  initialGuestStreamState,
  type GuestStreamState,
  parseGuestStreamEvent,
  unplacedGuestMessages,
} from "./guestStream.logic";
import { guestTurnItemSource } from "./guestTurnItemSource";

// A reload keeps the tab's session, so it keeps which messages still wait for a row too.
const AWAITING_ROWS_KEY = "t3:guest-awaiting-rows";
const AWAITING_ROWS_LIMIT = 50;

function readAwaitingRowIds(): ReadonlySet<GuestMessageId> {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(AWAITING_ROWS_KEY) ?? "[]");
    return new Set(
      Array.isArray(stored)
        ? stored.filter((id) => typeof id === "string").map((id) => GuestMessageId.make(id))
        : [],
    );
  } catch {
    return new Set();
  }
}

function writeAwaitingRowIds(ids: ReadonlySet<GuestMessageId>) {
  try {
    sessionStorage.setItem(AWAITING_ROWS_KEY, JSON.stringify([...ids].slice(-AWAITING_ROWS_LIMIT)));
  } catch {}
}

const decodeHistoryPage = Schema.decodeUnknownOption(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);

/** What the server says about a refusal, or null when the request never got an answer. */
const refusalMessage = (error: unknown) =>
  isGuestRequestError(error) && error.message !== "" ? error.message : null;

/** Resolves to the page, or to a message the guest can read. */
async function fetchGuestHistoryPage(
  session: GuestLinkSession,
  cursor: string,
  signal: AbortSignal,
): Promise<OrchestrationV2ThreadHistoryPage | string> {
  const m = await getMessages();
  const failed = m(msg("Could not load earlier turns. Try again."));
  try {
    const response = await session.request(
      `${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(session.shareId)}&cursor=${encodeURIComponent(cursor)}&compactIds=1&compactItemBodies=1`,
      { signal },
    );
    return Option.getOrElse(decodeHistoryPage(await response.json()), () => failed);
  } catch (error) {
    return refusalMessage(error) ?? failed;
  }
}

async function saveGuestFile(session: GuestLinkSession, file: { id: string; name: string }) {
  const m = await getMessages();
  const progress = toastManager.add({
    type: "loading",
    title: m(msg`Downloading ${{ name: file.name }}…`),
  });
  try {
    const blob = await readGuestFile(
      session,
      guestAttachmentUrl(session.shareId, file.id),
      new AbortController().signal,
    );
    const url = URL.createObjectURL(asBytes(blob));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = file.name;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    toastManager.close(progress);
  } catch (error) {
    toastManager.update(
      progress,
      stackedThreadToast({
        type: "error",
        title: m(msg`Could not download ${{ name: file.name }}`),
        description: refusalMessage(error) ?? m(msg("Try again once this page is connected.")),
      }),
    );
  }
}

const STATUS_LABEL: Record<ThreadGuestMessageStatus, string | Msg> = {
  pending: msg("Waiting for approval"),
  sent: msg({ context: "message status" })`Sent`,
  dismissed: msg("Not sent"),
};

/** Why there is no guest link to open here. */
export type GuestLinkProblem = "missing" | "damaged" | "other_signaling";

const PROBLEM_COPY: Record<
  GuestLinkProblem,
  { readonly title: Msg | string; readonly detail: Msg | string }
> = {
  missing: {
    title: msg("Open your guest link again"),
    detail: msg(
      "This browser has no access to a shared thread here. The page may have been reloaded before you joined, its access may have ended, or the link was opened in another browser. If the link doesn't work any more, ask the owner for a new one.",
    ),
  },
  damaged: {
    title: msg("This guest link is damaged"),
    detail: msg("Part of the link is missing or changed. Copy the whole link and open it again."),
  },
  other_signaling: {
    title: msg("This link doesn't work here"),
    detail: msg(
      "This web app only works with F10's own signaling server, and this link uses another one. Ask the owner for a link to a web app that allows it.",
    ),
  },
};

const TROUBLE_COPY: Record<GuestTrouble, Msg | string> = {
  join_unanswered: msg(
    "The owner's computer didn't answer. It may be off or offline, or the link may be closed or expired.",
  ),
  unreachable: msg(
    "The owner's computer can't be reached. It may be off or offline, or a network in between may block direct connections.",
  ),
  time_up: msg(
    "The owner's computer can't be reached, and by this device's clock the link's time is up. If the clock is right, ask the owner for a new link.",
  ),
  signaling: msg(
    "The server that sets up the connection can't be reached, or got too many requests. Check this device's internet connection.",
  ),
  clock: msg(
    "The clock of this device or of the owner's computer is wrong. Set the time automatically, then try again.",
  ),
  full: msg(
    "This link is already open in as many browsers as it allows. Ask the owner for a new one.",
  ),
  page_outdated: msg("The owner's F10 Code is newer than this page. Reload the page."),
  owner_outdated: msg("The owner's F10 Code is too old for this page. Ask the owner to update it."),
  browser_outdated: msg(
    "This browser can't make the encrypted connection F10 Code needs. Update it or use another one.",
  ),
  tabs: msg(
    "This guest link is open in too many tabs of this browser. Close one, and this page goes on.",
  ),
  too_often: msg(
    "This browser has connected to the shared thread many times in a short while, so it has to wait.",
  ),
  paused: msg("The owner paused guest links. This page goes on once they are back on."),
  failed: msg("The owner's computer couldn't open the shared thread."),
};

/** Same column as the owner's timeline, so both views wrap text at the same width. */
const LANE = "chat-content-lane px-4";

/** The page a guest link opens. `link` is this browser's use of it, or why there is none. */
export function GuestPage({ link }: { readonly link: GuestLinkSession | GuestLinkProblem }) {
  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      {typeof link === "string" ? (
        <GuestNotice {...PROBLEM_COPY[link]} />
      ) : (
        <GuestLinkView link={link} />
      )}
      <ConfirmDialogHost />
    </div>
  );
}

function GuestNotice({
  title,
  detail,
  takesFocus = false,
}: {
  readonly title: Msg | string;
  readonly detail: Msg | string;
  readonly takesFocus?: boolean;
}) {
  const m = useMessages();
  return (
    <main className="min-h-0 flex-1">
      <StandalonePage>
        <StandalonePageHeader title={m(title)} description={m(detail)} takesFocus={takesFocus} />
      </StandalonePage>
    </main>
  );
}

function GuestLinkView({ link }: { readonly link: GuestLinkSession }) {
  const state = useSyncExternalStore(link.subscribe, link.getState);
  if (state.phase === "ended") return <EndedNotice />;
  if (state.phase === "invited") return <Invitation onJoin={link.join} />;
  if (state.phase === "joining" || state.session === null) {
    return <Connecting state={state} onRetry={link.retry} />;
  }
  if (state.session.guestName === null) return <NameForm link={link} state={state} />;
  return <GuestThreadView link={link} state={state} />;
}

function EndedNotice() {
  return (
    <GuestNotice
      takesFocus
      title={msg("This guest link has ended")}
      detail={msg(
        "The owner stopped sharing the thread, or the link's time is up. Ask the owner for a new link if you still need it.",
      )}
    />
  );
}

function Invitation({ onJoin }: { readonly onJoin: () => void }) {
  const gt = useGT();
  return (
    <main className="min-h-0 flex-1">
      <StandalonePage>
        <StandalonePageHeader
          title={gt`Join a shared thread`}
          description={gt`Someone shared a thread from their ${{ app: APP_BASE_NAME }} with you. You can follow it live and suggest messages, which the owner approves.`}
        />
        <p className="mt-3 text-sm text-muted-foreground">
          <T>
            Joining connects this browser straight to the owner's computer, end-to-end encrypted.
            That computer can see your IP address.
          </T>
        </p>
        <div className="mt-6">
          <Button onClick={onJoin}>
            <T context="verb, join a shared thread">Join</T>
          </Button>
        </div>
      </StandalonePage>
    </main>
  );
}

type WaitingState = Pick<
  Extract<GuestSessionState, { phase: "joining" }>,
  "trouble" | "retryAt" | "canRetry"
>;

/** When the page tries again, unless that is up to someone else. */
function useRetryText({ trouble, retryAt }: WaitingState): string | null {
  const gt = useGT();
  const locale = useFormattingLocale();
  if (trouble === null || trouble === "paused" || trouble === "tabs") return null;
  if (retryAt === "asked") return null;
  if (retryAt === null) return gt`Trying again…`;
  const time = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(
    retryAt,
  );
  return gt`This page tries again by itself at ${{ time }}.`;
}

function Connecting({
  state,
  onRetry,
}: {
  readonly state: WaitingState;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const retryText = useRetryText(state);
  return (
    <main className="min-h-0 flex-1">
      <StandalonePage>
        <div role="status">
          <StandalonePageHeader
            takesFocus
            title={state.trouble === null ? gt`Connecting…` : gt`Not connected yet`}
            description={
              state.trouble === null
                ? gt`Reaching the owner's computer. This can take a few seconds.`
                : m(TROUBLE_COPY[state.trouble])
            }
          />
          {retryText === null ? null : (
            <p className="mt-3 text-sm text-muted-foreground">{retryText}</p>
          )}
        </div>
        {state.trouble === "page_outdated" ? (
          <div className="mt-6">
            <Button onClick={() => window.location.reload()}>
              <T>Reload</T>
            </Button>
          </div>
        ) : state.canRetry ? (
          <div className="mt-6">
            <Button variant="outline" onClick={onRetry}>
              <T>Try again</T>
            </Button>
          </div>
        ) : null}
      </StandalonePage>
    </main>
  );
}

function NameForm({
  link,
  state,
}: {
  readonly link: GuestLinkSession;
  readonly state: Extract<GuestSessionState, { phase: "joined" }>;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || submitting) return;
    setSubmitting(true);
    setError(null);
    await link.setName(trimmed).catch(async (cause: unknown) => {
      const m = await getMessages();
      setError(refusalMessage(cause) ?? m(msg("The connection was lost. Try again in a moment.")));
    });
    setSubmitting(false);
  };
  return (
    <main className="min-h-0 flex-1">
      <StandalonePage>
        <StandalonePageHeader
          title={gt`What's your name?`}
          description={gt`The owner sees it with your messages, and approves each one before the agent gets it.`}
        />
        <form className="mt-6 flex max-w-xs flex-col gap-3" onSubmit={submit}>
          <label className="flex flex-col gap-1.5 text-sm" htmlFor="guest-name">
            {gt`Your name`}
            <Input
              id="guest-name"
              autoFocus
              autoComplete="name"
              dir="auto"
              maxLength={GUEST_NAME_MAX_LENGTH}
              aria-invalid={error !== null || undefined}
              aria-describedby={error === null ? undefined : "guest-name-error"}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          {error !== null ? (
            <p id="guest-name-error" role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          <div>
            <Button type="submit" disabled={submitting || name.trim() === ""}>
              <T context="verb, open the shared thread">Continue</T>
            </Button>
          </div>
        </form>
        <div role="status" className="mt-6 empty:hidden">
          {state.connected ? null : <ConnectionNotice state={state} onRetry={link.retry} />}
        </div>
      </StandalonePage>
    </main>
  );
}

/** Says why the page isn't live, and what it does about it. Stands in a status region. */
function ConnectionNotice({
  state,
  onRetry,
}: {
  readonly state: WaitingState;
  readonly onRetry: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const retryText = useRetryText(state);
  return (
    <Alert variant="warning" size="compact" role="group">
      <WifiOffIcon aria-hidden />
      <AlertDescription>
        <span>
          {state.trouble === null ? gt`Reconnecting…` : m(TROUBLE_COPY[state.trouble])} {retryText}
        </span>
      </AlertDescription>
      {state.trouble === "page_outdated" ? (
        <AlertAction>
          <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
            <T>Reload</T>
          </Button>
        </AlertAction>
      ) : state.canRetry ? (
        <AlertAction>
          <Button size="xs" variant="outline" onClick={onRetry}>
            <T>Try again</T>
          </Button>
        </AlertAction>
      ) : null}
    </Alert>
  );
}

function GuestThreadView({
  link,
  state,
}: {
  readonly link: GuestLinkSession;
  readonly state: Extract<GuestSessionState, { phase: "joined" }>;
}) {
  const m = useMessages();
  const [stream, dispatch] = useReducer(applyGuestStreamEvent, null, () => ({
    ...initialGuestStreamState,
    awaitingRowIds: readAwaitingRowIds(),
  }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- persists the awaiting row ids to sessionStorage so a reload keeps them
  useEffect(() => writeAwaitingRowIds(stream.awaitingRowIds), [stream.awaitingRowIds]);
  // Why the thread doesn't come although the connection holds, which only its stream learns.
  const [streamTrouble, setStreamTrouble] = useState<GuestTrouble | null>(null);
  const pageGone = useRef<AbortController>(null);

  const [historyLoad, setHistoryLoad] = useState<{
    readonly cursor: string;
    readonly error: string | null;
  } | null>(null);
  const snapshotGenRef = useRef(0);
  const historyCursor = stream.historyCursor;
  // A load for an older cursor is stale: a page or a reconnect snapshot moved the cursor on.
  const currentLoad = historyLoad?.cursor === historyCursor ? historyLoad : null;
  const loadingHistory = currentLoad !== null && currentLoad.error === null;
  const historyError = currentLoad?.error ?? null;
  const loadEarlier = async () => {
    if (historyCursor === null || loadingHistory) return;
    const startGen = snapshotGenRef.current;
    let cursor = historyCursor;
    let continuationBudget = EMPTY_EARLIER_HISTORY_CONTINUATION_BUDGET;
    while (true) {
      const request = { cursor, error: null };
      setHistoryLoad(request);
      const result = await fetchGuestHistoryPage(
        link,
        cursor,
        pageGone.current?.signal ?? AbortSignal.abort(),
      );
      if (snapshotGenRef.current !== startGen) return;
      if (typeof result === "string") {
        setHistoryLoad((current) =>
          current === request ? { ...request, error: result } : current,
        );
        return;
      }
      if (result.hasMoreHistory && result.nextCursor === cursor) {
        const error = m(msg("Could not load earlier turns. Try again."));
        setHistoryLoad((current) => (current === request ? { ...request, error } : current));
        return;
      }
      dispatch({ type: "history-page", cursor, page: result });
      const nextBudget = nextEarlierHistoryContinuationBudget(result, continuationBudget);
      if (nextBudget === null || result.nextCursor === null) {
        setHistoryLoad((current) => (current === request ? null : current));
        return;
      }
      continuationBudget = nextBudget;
      cursor = result.nextCursor;
    }
  };
  const onLoadEarlier = useStableCallback(() => void loadEarlier());
  const historyControls: MessagesTimelineHistoryControls | undefined =
    historyCursor === null
      ? undefined
      : {
          hasMoreHistory: true,
          loading: loadingHistory,
          error: historyError,
          onLoadEarlier,
        };

  const broadcasting = useBroadcastModeEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets document.title to the shared thread's title
  useEffect(() => {
    if (stream.view) document.title = broadcasting ? APP_DISPLAY_NAME : stream.view.title;
  }, [broadcasting, stream.view]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the shared thread's stream over the guest connection until unmount
  useEffect(() => {
    const controller = new AbortController();
    pageGone.current = controller;
    void followGuestEvents(
      link,
      `${GUEST_ROUTE_PREFIX}/stream?${GUEST_SHARE_PARAM}=${encodeURIComponent(link.shareId)}&compactTurnItems=1&dedupeBodies=1&compactIds=1&textDeltas=1&compactItemBodies=1&pruneOffWindowMessages=1`,
      {
        signal: controller.signal,
        onData: (data) => {
          setStreamTrouble(null);
          const event = parseGuestStreamEvent(data);
          if (event === null) return;
          if (event.type === "ended") {
            link.end();
            return "stop";
          }
          if (event.type === "thread" && event.item.kind === "snapshot") {
            snapshotGenRef.current += 1;
            setHistoryLoad(null);
          }
          dispatch(event);
          return event.type === "thread" ? "live" : undefined;
        },
        urgent: true,
        onTrouble: (error) => setStreamTrouble(error?.reason === "paused" ? "paused" : "failed"),
      },
    );
    return () => {
      snapshotGenRef.current += 1;
      controller.abort();
    };
  }, [link]);

  const waiting: WaitingState | null = !state.connected
    ? state
    : streamTrouble === null
      ? null
      : { trouble: streamTrouble, retryAt: null, canRetry: false };
  if (stream.ended) return <EndedNotice />;
  if (stream.view === null || stream.projection === null) {
    return (
      <Connecting
        state={waiting ?? { trouble: null, retryAt: null, canRetry: false }}
        onRetry={link.retry}
      />
    );
  }
  return (
    <GuestThread
      link={link}
      view={stream.view}
      projection={stream.projection}
      awaitingRowIds={stream.awaitingRowIds}
      historyControls={historyControls}
      notice={waiting === null ? null : <ConnectionNotice state={waiting} onRetry={link.retry} />}
    />
  );
}

/** The owner's timeline, read-only, with the guest's own messages and composer below it. */
function GuestThread({
  link,
  view: { shareId, title, expiresAt, messages, model },
  projection,
  awaitingRowIds,
  historyControls,
  notice,
}: {
  readonly link: GuestLinkSession;
  readonly view: GuestShareView;
  readonly projection: OrchestrationV2ThreadProjection;
  readonly awaitingRowIds: GuestStreamState["awaitingRowIds"];
  readonly historyControls: MessagesTimelineHistoryControls | undefined;
  /** Stands above the composer while the thread isn't live. */
  readonly notice: ReactNode;
}) {
  const gt = useGT();
  // The routes name the thread's files; `media` reads them over the guest's connection.
  const [media] = useState(() => makeGuestMedia(link));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- frees the blob URLs when the thread leaves the page
  useEffect(() => () => media.dispose(), [media]);
  const [expandedImage, setExpandedImage] = useState<ExpandedImagePreview | null>(null);
  const [attachmentUrls] = useState(() => createGuestAttachmentUrls(shareId));
  // Expanded rows read detail and command output through the guest routes.
  const [turnItemSource] = useState(() => guestTurnItemSource(link));
  const saveFile = useStableCallback(
    (file: { readonly id: string; readonly name: string }) => void saveGuestFile(link, file),
  );
  const expandImage = useStableCallback((preview: ExpandedImagePreview) =>
    setExpandedImage(preview),
  );
  const hostImageUrl = useStableCallback((path: string) => guestMediaUrl(shareId, path));
  const renderHtmlRender = useStableCallback(
    (row: Extract<TimelineRow, { kind: "html-render" }>) => (
      <p className="rounded-lg border border-border px-3 py-2.5 text-xs text-muted-foreground">
        {gt`Visual: ${{ title: row.htmlRender.title }}. Guests can't open visuals. Ask the owner to show it to you.`}
      </p>
    ),
  );
  return (
    <OwnerMessageAuthorContext
      value={gt({ context: "author of the thread owner's messages, on the guest page" })`Owner`}
    >
      <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2.5">
        <h1
          ref={focusHeading}
          tabIndex={-1}
          className="min-w-0 flex-1 truncate text-sm font-medium outline-none"
          dir={textDirection(title)}
        >
          {title}
        </h1>
        <ExpiryLabel expiresAt={expiresAt} />
      </header>
      <main className="flex min-h-0 flex-1 flex-col">
        <PageMediaContext value={media}>
          <HostImageUrlContext value={hostImageUrl}>
            <ReadOnlyThreadTimeline
              // No ":" so the timeline finds no environment thread behind the key.
              threadKey={`guest-${shareId}`}
              projection={projection}
              historyControls={historyControls}
              turnItemSource={turnItemSource}
              attachmentUrls={attachmentUrls}
              onImageExpand={expandImage}
              onFileOpen={saveFile}
              renderHtmlRender={renderHtmlRender}
              renderFooter={(items) => {
                const unplaced = unplacedGuestMessages(messages, items, awaitingRowIds);
                return unplaced.length === 0 ? null : (
                  <ol className="chat-content-lane flex flex-col gap-4 pb-4">
                    {unplaced.map((message) => (
                      <li key={message.id}>
                        <UnplacedGuestMessage
                          shareId={shareId}
                          message={message}
                          onExpandImage={expandImage}
                          onSaveFile={saveFile}
                        />
                      </li>
                    ))}
                  </ol>
                );
              }}
            >
              {({ scrollToEnd }) => (
                <>
                  <div role="status" className={cn(LANE, "shrink-0 pb-2 empty:hidden")}>
                    {notice}
                  </div>
                  <div className={cn(LANE, "shrink-0 pb-4")}>
                    <GuestComposer link={link} model={model} onSent={scrollToEnd} />
                  </div>
                </>
              )}
            </ReadOnlyThreadTimeline>
          </HostImageUrlContext>
          {expandedImage === null ? null : (
            <ExpandedImageDialog preview={expandedImage} onClose={() => setExpandedImage(null)} />
          )}
        </PageMediaContext>
      </main>
    </OwnerMessageAuthorContext>
  );
}

function ExpiryLabel({ expiresAt }: { readonly expiresAt: string }) {
  const expired = useDeadlinePassed(Date.parse(expiresAt));
  const nowMinute = useNowMinute();
  const m = useMessages();
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {expired ? m(msg("Expired")) : formatGuestExpiry(expiresAt, Date.parse(`${nowMinute}Z`), m)}
    </span>
  );
}

const BUBBLE =
  "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]";

/** A guest message the owner has not sent yet, or chose not to send. */
function UnplacedGuestMessage({
  shareId,
  message,
  onExpandImage,
  onSaveFile,
}: {
  readonly shareId: GuestShareView["shareId"];
  readonly message: ThreadGuestMessage;
  readonly onExpandImage: (preview: ExpandedImagePreview) => void;
  readonly onSaveFile: (file: { readonly id: string; readonly name: string }) => void;
}) {
  // A dismissed message's files are deleted, so only their names remain.
  const served = message.status !== "dismissed";
  const gt = useGT();
  const m = useMessages();
  const url = (attachment: { readonly id: string }) => guestAttachmentUrl(shareId, attachment.id);
  return (
    <div className="flex flex-col items-end gap-1">
      <GuestMessageName name={gt({ context: "the guest's own messages" })`You`} />
      <div
        className={cn(
          BUBBLE,
          guestBubbleClassName(message.status !== "sent"),
          message.status === "dismissed" ? "text-muted-foreground" : "text-message-foreground",
        )}
      >
        <GuestMessageAttachments
          attachments={message.attachments ?? []}
          imageUrl={(attachment) => (served ? url(attachment) : undefined)}
          onOpenImage={(attachment) =>
            onExpandImage({
              images: [
                { src: url(attachment), name: attachment.name, mimeType: attachment.mimeType },
              ],
              index: 0,
            })
          }
          {...(served ? { onOpenFile: onSaveFile, savesFiles: true } : {})}
        />
        {message.text ? <span>{message.text}</span> : null}
      </div>
      <p className="me-1 text-2xs text-muted-foreground">{m(STATUS_LABEL[message.status])}</p>
    </div>
  );
}

/** The thread's model, labeled as the owner's composer labels it, with no way to change it. */
function GuestModelLabel({ model }: { readonly model: GuestThreadModel }) {
  const label = getTriggerDisplayModelName({ slug: model.name, ...model }, model.driver);
  const fullLabel = getDisplayModelName({ slug: model.name, ...model });
  const gt = useGT();
  return (
    <ComposerControl
      render={<span />}
      aria-label={gt`Model: ${{ model: fullLabel }}`}
      className="pointer-events-none min-w-0 shrink"
    >
      {model.driver === null ? null : (
        <ProviderInstanceIcon
          driverKind={model.driver}
          displayName={label}
          className="size-4"
          iconClassName="size-4"
        />
      )}
      <span className="min-w-0 truncate" data-chat-provider-model-picker-label="true">
        {label}
      </span>
    </ComposerControl>
  );
}

interface StagedFile {
  readonly key: string;
  readonly file: File;
}

/** A staged image's thumbnail; its object URL lives as long as the element. */
function StagedImage({ file }: { readonly file: File }) {
  return (
    <img
      alt={file.name}
      className="size-full object-cover"
      ref={(image) => {
        if (!image) return;
        const url = URL.createObjectURL(file);
        image.src = url;
        return () => URL.revokeObjectURL(url);
      }}
    />
  );
}

/** Resolves to null once the server has the message, or to why it may not. */
async function postGuestMessage(link: GuestLinkSession, form: FormData): Promise<string | null> {
  const m = await getMessages();
  const state = link.getState();
  if (state.phase === "joined" && !state.connected) {
    return m(msg("Not connected. Send it once this page has reconnected."));
  }
  try {
    await link.request(
      `${GUEST_ROUTE_PREFIX}/messages?${GUEST_SHARE_PARAM}=${encodeURIComponent(link.shareId)}`,
      { method: "POST", body: form },
    );
    return null;
  } catch (error) {
    if (isGuestRequestError(error)) {
      return refusalMessage(error) ?? m(msg("Something went wrong. Try again."));
    }
    return m(
      msg(
        "The connection was lost while sending. If the message doesn't show up above, send it again.",
      ),
    );
  }
}

function GuestComposer({
  link,
  model,
  onSent,
}: {
  readonly link: GuestLinkSession;
  readonly model: GuestThreadModel;
  /** The guest's own message comes into view even if they had scrolled up, as the owner's does. */
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<StagedFile>>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nextFileKey = useRef(0);
  const textEdits = useRef(0);
  const { resolvedTheme } = useTheme();
  const addFiles = (added: ReadonlyArray<File>) => {
    if (added.length === 0) return;
    const next = [
      ...files,
      ...added.map((file) => ({ key: `staged-${nextFileKey.current++}`, file })),
    ];
    const problem = guestFilesProblem(
      next.map((staged) => staged.file),
      m,
    );
    setError(problem);
    if (problem === null) setFiles(next);
  };
  const send = async () => {
    const trimmed = text.trim();
    if ((trimmed === "" && files.length === 0) || sending) return;
    setSending(true);
    const sentFiles = files;
    const sentTextEdit = textEdits.current;
    const form = new FormData();
    form.append("shareId", link.shareId);
    form.append("text", trimmed);
    for (const staged of sentFiles) form.append("file", staged.file, staged.file.name);
    const failure = await postGuestMessage(link, form);
    setSending(false);
    setError(failure);
    // Keep anything typed or attached while the request was in flight.
    if (failure === null) {
      onSent();
      if (textEdits.current === sentTextEdit) setText("");
      setFiles((current) => current.filter((staged) => !sentFiles.includes(staged)));
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Same as the app composer: Enter sends, Shift/Alt+Enter and IME composition are left alone.
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.nativeEvent.isComposing
    ) {
      event.preventDefault();
      if (!event.repeat) void send();
    }
  };
  // As in the app composer: pasted images attach, and other files attach when no text came along.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(event.clipboardData.files);
    const hasImage = pasted.some((file) => file.type.startsWith("image/"));
    if (pasted.length === 0 || (!hasImage && event.clipboardData.getData("text/plain") !== "")) {
      return;
    }
    event.preventDefault();
    addFiles(pasted);
  };
  return (
    <form
      className="flex flex-col gap-2 rounded-3xl border border-border bg-card px-4 pt-3 pb-2.5 shadow-composer dark:shadow-composer-dark"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {files.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label={gt`Attached files`}>
          {files.map((staged) => (
            <li
              key={staged.key}
              className="flex h-14 min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-border/80 bg-background/70 pe-1"
            >
              {staged.file.type.startsWith("image/") ? (
                <span className="size-14 shrink-0">
                  <StagedImage file={staged.file} />
                </span>
              ) : (
                <span className="flex min-w-0 items-center gap-2 ps-2 text-sm">
                  <PierreEntryIcon pathValue={staged.file.name} kind="file" theme={resolvedTheme} />
                  <span className="max-w-40 truncate" dir={textDirection(staged.file.name)}>
                    {staged.file.name}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatAttachmentSize(staged.file.size, m, locale)}
                  </span>
                </span>
              )}
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove ${{ name: staged.file.name }}`}
                onClick={() => {
                  setError(null);
                  setFiles((current) => current.filter((candidate) => candidate !== staged));
                }}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        aria-label={gt({ context: "message input" })`Message`}
        placeholder={gt({ context: "message input" })`Message`}
        rows={2}
        dir={markdownProseDirection(text)}
        maxLength={GUEST_MESSAGE_MAX_LENGTH}
        value={text}
        onChange={(event) => {
          textEdits.current += 1;
          setText(event.target.value);
        }}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        className="max-h-60 min-h-12 w-full resize-none bg-transparent text-sm outline-none field-sizing-content placeholder:text-placeholder"
      />
      <div className="flex items-center gap-3">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-label={gt`Files to attach`}
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            // The same file can be picked again after it is removed.
            event.target.value = "";
          }}
        />
        <ComposerControl
          aria-label={gt`Attach files`}
          onClick={() => fileInputRef.current?.click()}
        >
          <ComposerControlIcon icon={PaperclipIcon} />
        </ComposerControl>
        <GuestModelLabel model={model} />
        {error !== null ? (
          <p role="alert" className="min-w-0 flex-1 text-xs text-destructive">
            {error}
          </p>
        ) : (
          <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            <T>The owner approves each message</T>
          </p>
        )}
        <button
          type="submit"
          aria-label={gt({ context: "verb, sends the message" })`Send`}
          disabled={sending || (text.trim() === "" && files.length === 0)}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs hover:bg-message-action-hover focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64"
        >
          <ArrowUpIcon aria-hidden className="size-4" />
        </button>
      </div>
    </form>
  );
}
