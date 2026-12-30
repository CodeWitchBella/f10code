import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";
import { isPairingWebLink } from "./pairing";

/** The last pairing link Android opened this app with. The route names it only by its `id`. */
export const openedPairingLinkAtom = Atom.make<{
  readonly id: string;
  readonly link: string;
} | null>(null).pipe(Atom.keepAlive, Atom.withLabel("mobile:opened-pairing-link"));

let openedLinks = 0;

/**
 * Sends a web app's pairing link to the pairing form, and leaves any other URL alone. The link's
 * one-time code and keys stay out of what React Navigation gets, which keeps a route's path and
 * params in its state and logs the URLs it can't handle. Nothing in the link but the link itself
 * reaches the form, so no parameter of it can start or retarget a pairing.
 */
export function takePairingWebLink(url: string): string {
  if (!isPairingWebLink(url)) return url;
  if (!/#./.test(url)) return "f10code://connections/new";
  openedLinks += 1;
  const id = String(openedLinks);
  appAtomRegistry.set(openedPairingLinkAtom, { id, link: url });
  return `f10code://connections/new?opened=${id}`;
}
