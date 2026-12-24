import { T } from "gt-react";
import { useId } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { showPageAnyway } from "./pageSealing";

/** Stands in for a page this browser can't keep off the network, until the reader asks for it. */
export function UnsealedPageCard(props: {
  readonly pageId: string;
  /** The page's title, for screen readers: a thread can hold several cards. */
  readonly title: string | undefined;
  readonly className?: string | undefined;
}) {
  const textId = useId();
  return (
    <div
      role="group"
      aria-label={props.title}
      className={cn(
        "overflow-y-auto scrollbar-gutter-both bg-background p-4",
        props.className,
        "flex",
      )}
    >
      <div className="m-auto flex max-w-md flex-col items-center gap-3 text-center">
        <div id={textId} className="space-y-1 text-pretty">
          <p className="font-medium text-foreground text-sm">
            <T>This page could send what it contains to other sites</T>
          </p>
          <p className="text-muted-foreground text-xs">
            <T>
              This browser can't fully block a page's network access. The T3 Code desktop app and
              current Chrome or Edge on a computer can.
            </T>
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          aria-describedby={textId}
          onClick={(event) => showPageAnyway(props.pageId, event.currentTarget)}
        >
          <T>Show anyway</T>
        </Button>
      </div>
    </div>
  );
}
