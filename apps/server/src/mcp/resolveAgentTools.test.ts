import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import { listAgentTools, resolveAgentTools, vmThreadMcpServerNames } from "./resolveAgentTools.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });
});

describe("vmThreadMcpServerNames", () => {
  // Each name is a command the host runs for the guest, so only an explicit opt-in counts.
  it("gives a VM thread only stdio servers the environment opted in and the thread has on", () => {
    const stdio = (command: string) => ({ type: "stdio" as const, command, args: [], env: [] });
    const vmSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: {
        docs: { enabled: true, vmThreads: true, transport: stdio("docs-mcp") },
        notes: { enabled: true, transport: stdio("notes-mcp") },
        off: { enabled: false, vmThreads: true, transport: stdio("off-mcp") },
        tracker: { enabled: true, vmThreads: true, transport: stdio("tracker-mcp") },
        remote: {
          enabled: true,
          vmThreads: true,
          transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
        },
      },
      projectSettingsOverrides: {
        // The project's own `tracker` is another command, so the environment's opt-in stays behind.
        [projectId]: { mcpServers: { tracker: { enabled: true, transport: stdio("other") } } },
      },
    } satisfies ServerSettings;

    expect([...vmThreadMcpServerNames(vmSettings, null)].toSorted()).toEqual(["docs", "tracker"]);
    expect([...vmThreadMcpServerNames(vmSettings, projectId)]).toEqual(["docs"]);
    // A thread switches servers off, or on, but never opts one in.
    expect([
      ...vmThreadMcpServerNames(vmSettings, null, {
        mcpServers: { docs: false, off: true, notes: true },
      }),
    ]).toEqual(["off", "tracker"]);
  });
});
