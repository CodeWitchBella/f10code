import {
  createVcsActionManager,
  createVcsEnvironmentAtoms,
} from "@t3tools/client-runtime/state/vcs";

import { connectionAtomRuntime } from "../connection/runtime";
import { foregroundReturnsAtom } from "./foreground-returns";

export const vcsEnvironment = createVcsEnvironmentAtoms(connectionAtomRuntime, {
  returnsAtom: foregroundReturnsAtom,
});
export const vcsActionManager = createVcsActionManager(connectionAtomRuntime);
