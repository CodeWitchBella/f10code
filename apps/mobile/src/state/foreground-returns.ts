import { Atom } from "effect/reactivity";

/** Counts the app's returns from the background; `App.tsx` adds them. */
export const foregroundReturnsAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-foreground-returns"),
);
