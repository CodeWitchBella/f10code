import { it } from "@effect/vitest";
import { assert } from "vite-plus/test";

import { workflowAgentTranscriptName } from "./workflowAgentTranscript.ts";

// A VM guest chooses subagent ids, so an id must never name a path outside the transcript folder.
it.each([
  ["a1", "agent-a1.jsonl"],
  ["task-toolu_01", "agent-task-toolu_01.jsonl"],
  ["../../escape", undefined],
  ["a/b", undefined],
  ["", undefined],
])("names the transcript of subagent %j", (agentId, name) => {
  assert.equal(workflowAgentTranscriptName(agentId), name);
});
