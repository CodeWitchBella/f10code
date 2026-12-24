import type { ComponentProps } from "react";

import { cn } from "~/lib/utils";

/** The entries a settings row's Add field collects, wrapping once the row is wide enough. */
function List({ className, ...props }: ComponentProps<"ul">) {
  return (
    <ul
      className={cn(
        "mt-2.5 flex flex-col gap-1.5 @min-[32rem]/settings-row:flex-row @min-[32rem]/settings-row:flex-wrap",
        className,
      )}
      {...props}
    />
  );
}

/** One entry; its controls, such as a remove button, go last. */
function Item({ className, ...props }: ComponentProps<"li">) {
  return (
    <li
      className={cn(
        "flex min-w-0 items-center gap-1 rounded-md border border-border/60 bg-muted/30 py-0.5 pl-2 pr-0.5 text-xs",
        className,
      )}
      {...props}
    />
  );
}

export const SettingsChips = { List, Item };
