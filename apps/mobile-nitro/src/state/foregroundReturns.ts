import * as Atom from "effect/reactivity/Atom";

import { createForegroundReturnTracker } from "../connection/appStateWakeups.ts";
import { currentAppState, onAppStateChange } from "../platform/deviceSignals.ts";

// Kept outside the atom, so a rebuild of it does not look like a return to the steady rows.
let foregroundReturns = 0;
/** Counts returns from the background, not Control Center or the app switcher. */
export const foregroundReturnsAtom = Atom.make((get) => {
  const returned = createForegroundReturnTracker(currentAppState());
  get.addFinalizer(
    onAppStateChange((state) => {
      if (!returned(state)) return;
      foregroundReturns += 1;
      get.setSelf(foregroundReturns);
    }),
  );
  return foregroundReturns;
}).pipe(Atom.keepAlive, Atom.withLabel("nitro:foreground-returns"));
