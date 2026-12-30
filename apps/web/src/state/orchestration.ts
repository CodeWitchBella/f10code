import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import * as Equal from "effect/Equal";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentThreadDetails } from "./threads";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
  vmAccessInputs: (environmentId, threadId) =>
    Atom.make((get) => {
      const thread =
        threadId === null
          ? null
          : get(environmentThreadDetails.quietThreadAtom(scopeThreadRef(environmentId, threadId)))
              ?.projection.thread;
      return [
        get(serverEnvironment.configValueAtom(environmentId))?.settings,
        thread?.vmAccess,
        thread?.toolOverrides?.mcpServers,
      ];
    }).pipe(Atom.withEquality<unknown>(Equal.equals)),
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});
