import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { projectEnvironment } from "../../state/projects";

/** A project file as it is on disk now. A missing one has `exists: false`. */
export const readProjectFile = (environmentId: EnvironmentId, cwd: string, relativePath: string) =>
  executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.readFile({
      environmentId,
      input: { cwd, relativePath, allowMissing: true },
    }),
    { refresh: true, reportFailure: false },
  );
