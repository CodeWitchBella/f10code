import { createContext, use, useEffect, useState } from "react";

/**
 * Loads media the browser can't fetch by its address, for a page whose files come over a connection
 * of its own (the guest page). Without one, every address goes to the browser as it is.
 */
export interface PageMedia {
  readonly loads: (src: string) => boolean;
  /** A URL the browser can show, good until `release`. */
  readonly acquire: (src: string) => {
    readonly url: Promise<string>;
    readonly release: () => void;
  };
}

export const PageMediaContext = createContext<PageMedia | null>(null);

/** An image no browser can show, so the element reports a failed load like any broken one. */
const BROKEN_IMAGE = "data:,";

/** What to give an `<img>` for `src`: undefined while the page loads it. */
export function usePageMediaUrl(src: string | undefined): string | undefined {
  const media = use(PageMediaContext);
  const own = src !== undefined && media?.loads(src) === true;
  const [loaded, setLoaded] = useState<{ readonly src: string; readonly url: string } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the file over the page's connection and holds its URL while the element is mounted
  useEffect(() => {
    if (!own || media === null) return;
    let live = true;
    const { url, release } = media.acquire(src);
    url.then(
      (ready) => {
        if (live) setLoaded({ src, url: ready });
      },
      () => {
        if (live) setLoaded({ src, url: BROKEN_IMAGE });
      },
    );
    return () => {
      live = false;
      release();
    };
  }, [media, own, src]);
  if (!own) return src;
  return loaded?.src === src ? loaded.url : undefined;
}
