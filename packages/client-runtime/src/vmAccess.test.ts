import { EnvironmentId, ProjectId, ThreadId, VmAccessView } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { allowlistCandidateHost, vmReadingRows } from "./vmAccess.ts";

describe("allowlistCandidateHost", () => {
  it.each([
    ["example.org", "example.org"],
    ["Registry.NPMJS.org.", "registry.npmjs.org"],
    // T3's own routes deny paths, not hosts; an allowlist entry would change nothing.
    ["git.t3.internal", null],
    ["api.t3.internal", null],
    ["t3.internal", null],
    ["  ", null],
  ])("offers %j to the allowlist as %j", (hostname, expected) => {
    expect(allowlistCandidateHost(hostname)).toBe(expected);
  });
});

// As a server from before threads could be handed over answers.
const older = Schema.decodeSync(VmAccessView)({
  forge: { value: "off", inherited: "off", source: "environment" },
  readableProjects: [],
  network: [],
  credentials: [],
  mcpServers: [],
});

describe("vmReadingRows", () => {
  const environmentId = EnvironmentId.make("environment-1");
  const projects = ["one", "two", "three"].map((id) => ({
    environmentId,
    id: ProjectId.make(id),
    title: id,
  }));

  it.each([
    [0, 0, undefined],
    [1, 0, "1 thread"],
    [0, 2, "2 projects"],
    [1, 2, "1 thread, 2 projects"],
  ])("says what %i threads and %i projects are", (threads, on, expected) => {
    const view: VmAccessView = {
      ...older,
      handedOver: [
        ...Array.from({ length: threads }, (_, index) => ({
          threadId: ThreadId.make(`t${index}`),
        })),
        { threadId: ThreadId.make("gone"), unreadable: "deleted" as const },
      ],
      readableProjects: projects.slice(0, on).map(({ id }) => ({
        projectId: id,
        on: true,
        inherited: true,
        source: "project" as const,
      })),
    };
    expect(vmReadingRows(view, { environmentId }, { projects, threads: [] }, "").summary).toBe(
      expected,
    );
  });
});
