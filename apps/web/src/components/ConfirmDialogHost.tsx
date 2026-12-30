import { msg, T, useMessages } from "gt-react";
import {
  type ComponentProps,
  type RefObject,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { confirmDialogsFor } from "../confirmDialog";
import { useOwnerWindow } from "../lib/ownerWindow";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogAction,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "./ui/alert-dialog";
import { Button } from "./ui/button";
import { ScrollArea } from "./ui/scroll-area";
import type { MessageResolver } from "../i18n/messages";

type ConfirmationCopy = {
  readonly title: string;
  readonly description: string | null;
};

// LocalApi.confirm takes one string; translated questions may end in a full-width mark.
const QUESTION_MARK = /[?？]/;
// Avoid splitting on ASCII `?` inside URLs (e.g. `https://example.com?foo=bar`).
const SENTENCE_QUESTION_MARK = /？|\?(?=\s|$)/;

export function resolveConfirmDialogCopy(
  message: string,
  resolve: MessageResolver,
): ConfirmationCopy {
  const normalizedMessage = message.trim();
  const lines = normalizedMessage.split("\n");
  const questionLineIndex = lines.findIndex((line) => QUESTION_MARK.test(line.trim().slice(-1)));

  if (questionLineIndex >= 0) {
    const title = lines[questionLineIndex]!.trim();
    const description = lines
      .filter((_, index) => index !== questionLineIndex)
      .join("\n")
      .trim();
    return { title, description: description || null };
  }

  const questionMarkIndex = normalizedMessage.search(SENTENCE_QUESTION_MARK);
  if (questionMarkIndex >= 0) {
    return {
      title: normalizedMessage.slice(0, questionMarkIndex + 1).trim(),
      description: normalizedMessage.slice(questionMarkIndex + 1).trim() || null,
    };
  }

  return {
    title: resolve(msg("Confirm action")),
    description: normalizedMessage || resolve(msg("This action requires your confirmation.")),
  };
}

/** Longer than the system waits for the next click of a double or triple one. */
const CLICKS_OVER_MS = 800;

/**
 * Can't be hit by the clicks or keys that opened the dialog: works once none came for a moment. A
 * page in a frame that takes the focus doesn't keep it, or the next Tab could end up here.
 */
function ButtonAfterClicks({
  cancelRef,
  ...props
}: ComponentProps<typeof Button> & { readonly cancelRef: RefObject<HTMLButtonElement | null> }) {
  const view = useOwnerWindow();
  const [ready, setReady] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- waits for the user's hands to rest, which only window events tell
  useEffect(() => {
    let timer = ready ? undefined : view.setTimeout(() => setReady(true), CLICKS_OVER_MS);
    const wait = () => {
      if (ready) return;
      view.clearTimeout(timer);
      timer = view.setTimeout(() => setReady(true), CLICKS_OVER_MS);
    };
    let refocus: number | undefined;
    const onBlur = () => {
      wait();
      // The frame is the active element only after this event.
      refocus = view.setTimeout(() => {
        if (view.document.activeElement?.tagName !== "IFRAME") return;
        setReady(false);
        cancelRef.current?.focus();
      });
    };
    view.addEventListener("pointerdown", wait, true);
    view.addEventListener("keydown", wait, true);
    view.addEventListener("blur", onBlur);
    return () => {
      view.clearTimeout(timer);
      view.clearTimeout(refocus);
      view.removeEventListener("pointerdown", wait, true);
      view.removeEventListener("keydown", wait, true);
      view.removeEventListener("blur", onBlur);
    };
  }, [cancelRef, ready, view]);
  return <Button {...props} disabled={!ready} />;
}

export function ConfirmDialogHost() {
  const m = useMessages();
  const queue = confirmDialogsFor(useOwnerWindow());
  const state = useSyncExternalStore(queue.subscribe, queue.read, queue.read);

  const copy = resolveConfirmDialogCopy(state.status === "idle" ? "" : state.message, m);
  const confirmVariant = state.status === "idle" ? "default" : state.variant;
  const focusConfirm = state.status !== "idle" && state.initialFocus === "confirm";
  const details = state.status === "idle" ? null : state.details;
  const cancelRef = useRef<HTMLButtonElement>(null);
  const onCancel = () => queue.respond(state, false);
  const onConfirm = () => queue.respond(state, true);

  return (
    <AlertDialog
      open={state.status === "confirming"}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) queue.completeClose(state);
      }}
    >
      <AlertDialogPopup topmost>
        <AlertDialogHeader className={details ? "shrink-0" : undefined}>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          {copy.description ? (
            <AlertDialogDescription className="whitespace-pre-line">
              {copy.description}
            </AlertDialogDescription>
          ) : null}
        </AlertDialogHeader>
        {details ? (
          <ScrollArea scrollFade>
            <div className="px-6 pb-4">{details}</div>
          </ScrollArea>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose ref={cancelRef} render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          {state.status !== "idle" && state.afterClicks === true ? (
            <ButtonAfterClicks cancelRef={cancelRef} variant={confirmVariant} onClick={onConfirm}>
              <T>Confirm</T>
            </ButtonAfterClicks>
          ) : focusConfirm && confirmVariant === "default" ? (
            <AlertDialogAction onClick={onConfirm}>
              <T>Confirm</T>
            </AlertDialogAction>
          ) : (
            <Button variant={confirmVariant} onClick={onConfirm}>
              <T>Confirm</T>
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
