import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ThreadId,
  VmAccessChange,
  VmAccessView,
} from "@t3tools/contracts";
import { applyVmAccessChange, resolveVmAccess, vmHostChange } from "@t3tools/shared/vmAccess";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  allowlistCandidateHost,
  previewVmAccess,
  vmReadingRows,
  vmRowReachChange,
  mergeVmAccessChange,
  vmRowSwitchChange,
} from "./vmAccess.ts";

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

const asSent = Schema.decodeSync(VmAccessChange);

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
          vmNetworkAllowlist: ["all.test", { host: "down.test", registry: "npm" }],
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
        { network: { [entry]: { ...quiet, off: true } } },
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

describe("vmRowSwitchChange", () => {
  it("brings a host back as it was, and never for more, also in a draft", () => {
    const projectId = ProjectId.make("project-1");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      vmNetworkAllowlist: ["all.test", { host: "down.test" }],
    };
    const npm = { registry: "npm" as const };
    for (const entry of ["all.test", "down.test", "own.test"]) {
      for (const reach of ["all", npm, {}] as const) {
        const at = JSON.stringify([entry, reach]);
        const start = vmHostChange(entry, reach);
        // What a draft holds goes to the server as one change.
        const rowOf = (draft: VmAccessChange) =>
          resolveVmAccess(
            settings,
            projectId,
            applyVmAccessChange({}, asSent(draft)),
          ).view.network.find((row) => row.entry === entry)!;
        const off = mergeVmAccessChange(start, vmRowSwitchChange(rowOf(start), false))!;
        expect(rowOf(off).on, at).toBe(false);
        const on = mergeVmAccessChange(off, vmRowSwitchChange(rowOf(off), true)) ?? {};
        // Off doesn't remember all requests over the settings' download only, so that one returns.
        const download = entry === "down.test" && reach === "all" ? {} : rowOf(start).download;
        expect([rowOf(on).on, rowOf(on).download], at).toEqual([true, download]);
      }
    }
    const [down] = resolveVmAccess(settings, projectId, {}).view.network.filter(
      (row) => row.entry === "down.test",
    );
    const open = applyVmAccessChange({}, vmRowReachChange(down!, "all"));
    expect(resolveVmAccess(settings, projectId, open).allowlist).toContain("down.test");
    // Back to the settings' own choice follows them again.
    expect(vmRowReachChange(down!, {})).toEqual(vmHostChange("down.test", null));
  });
});
