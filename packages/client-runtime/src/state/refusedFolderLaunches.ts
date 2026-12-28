import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

/**
 * Bumped when a launch that brings the project folder's changes fails. What was shown of the folder
 * then can't be sent again: the server takes it only while it is what the folder has.
 */
export const refusedFolderLaunchesAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive),
);

export const noteRefusedFolderLaunch = (
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
) => registry.update(refusedFolderLaunchesAtom(environmentId), (count) => count + 1);
