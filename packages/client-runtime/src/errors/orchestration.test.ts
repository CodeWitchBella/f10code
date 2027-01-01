import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2ThreadLaunchError } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { wasLaunchThreadIdTaken, wasLaunchThreadNotCreated } from "./orchestration.ts";

const launchError = (
  fields: { readonly threadIdTaken?: true; readonly threadNotCreated?: true } = {},
) =>
  new OrchestrationV2ThreadLaunchError({
    commandId: CommandId.make("command-1"),
    projectId: ProjectId.make("project-1"),
    message: "Failed to launch thread",
    ...fields,
  });

describe("launch refusals", () => {
  it("recognizes a taken thread id and a launch that made no thread, after a wire round trip", () => {
    const codec = Schema.toCodecJson(OrchestrationV2ThreadLaunchError);
    const decode = (error: OrchestrationV2ThreadLaunchError) =>
      Schema.decodeSync(codec)(Schema.encodeSync(codec)(error));

    expect(wasLaunchThreadIdTaken(decode(launchError({ threadIdTaken: true })))).toBe(true);
    expect(wasLaunchThreadIdTaken(decode(launchError()))).toBe(false);
    expect(wasLaunchThreadIdTaken(new Error("Failed to launch thread"))).toBe(false);

    expect(wasLaunchThreadNotCreated(decode(launchError({ threadNotCreated: true })))).toBe(true);
    expect(wasLaunchThreadNotCreated(decode(launchError({ threadIdTaken: true })))).toBe(true);
    // An older server, or one that couldn't tell.
    expect(wasLaunchThreadNotCreated(decode(launchError()))).toBe(false);
  });
});
