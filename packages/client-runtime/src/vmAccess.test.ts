import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type VmAccessChange,
  VmAccessView,
} from "@t3tools/contracts";
import { applyVmAccessChange, resolveVmAccess, vmHostChange } from "@t3tools/shared/vmAccess";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { allowlistCandidateHost, previewVmAccess, vmReadingRows } from "./vmAccess.ts";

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

describe("previewVmAccess", () => {
  // A row that is wrong until the server answers can show a host as open that is download only.
  it("shows a change to a host as the server will", () => {
    const projectId = ProjectId.make("project-1");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: {
          vmNetworkAllowlist: ["all.test"],
          vmNetworkDownloadHosts: [{ host: "down.test", registry: "npm" }],
        },
      },
    };
    const quiet = { registry: "npm", audit: false as const };
    const changes = ["all.test", "down.test", "own.test"].flatMap(
      (entry): ReadonlyArray<VmAccessChange> => [
        vmHostChange(entry, "all"),
        vmHostChange(entry, "off"),
        vmHostChange(entry, quiet),
        vmHostChange(entry, null),
        { network: { [entry]: true } },
      ],
    );
    for (const first of changes) {
      const owner = applyVmAccessChange({}, first);
      const { view } = resolveVmAccess(settings, projectId, owner);
      for (const change of [...changes, { reset: true as const }]) {
        const rows = resolveVmAccess(settings, projectId, applyVmAccessChange(owner, change)).view
          .network;
        // Adding a host as off shows nothing until the server lists it.
        const expected = rows.filter(
          ({ entry, on }) => on || view.network.some((row) => row.entry === entry),
        );
        expect(previewVmAccess(view, change).network, JSON.stringify([first, change])).toEqual(
          expected,
        );
      }
    }
  });
});
