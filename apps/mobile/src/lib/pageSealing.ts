import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";
import { requireOptionalNativeModule } from "expo";
import { Platform } from "react-native";

import { appAtomRegistry } from "../state/atom-registry";
import { useQuietThreadShell } from "../state/entities";
import { pageSealing } from "./pageSealing.logic";

/** Whether Android's WebView can hold a page to its network limits, name lookups included. */
export const webViewSealsPages =
  Platform.OS === "android" &&
  requireOptionalNativeModule<{ supported(): boolean }>("T3OfflinePage")?.supported() === true;

/** iOS can't hold a page either, but has no `html_render` from VM threads to ask about yet. */
export const holdsPagesBack = Platform.OS === "android" && !webViewSealsPages;

// Kept in memory only, so every page asks again after a restart.
const shownPages = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-shown-pages"),
);

export const showPageAnyway = (pageId: string) =>
  appAtomRegistry.update(shownPages, (shown) => new Set(shown).add(pageId));

export function usePageSealing(pageId: string, threadRef: ScopedThreadRef | null) {
  const thread = useQuietThreadShell(threadRef);
  const shown = useAtomValue(shownPages, (pages) => pages.has(pageId));
  return pageSealing({ holdsPagesBack, thread, shown });
}
