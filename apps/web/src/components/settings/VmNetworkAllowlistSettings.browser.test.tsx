import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";

const environmentId = EnvironmentId.make("vm-host");
const projectId = ProjectId.make("vm-project");
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Desk",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace/vm",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
  vmAvailability: { available: true },
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Desk",
    displayUrl: "http://localhost:12345",
    pinned: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Desk",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
  },
];
const projects: Project[] = [
  {
    id: projectId,
    environmentId,
    title: "VM project",
    workspaceRoot: "/workspace/vm",
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-12-04T00:00:00.000Z",
    updatedAt: "2026-12-04T00:00:00.000Z",
  },
];
const state = vi.hoisted(() => ({
  manageable: true,
  updateSettings: vi.fn(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
// Saving the allowlist needs providers:manage; settings:write alone is not enough.
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_id, scope) => scope !== "providers:manage" || state.manageable,
  useEnvironmentsWithScope: (_environments, scope) =>
    new Set(scope !== "providers:manage" || state.manageable ? [environmentId] : []),
  readEnvironmentScope: (_id, scope) => scope !== "providers:manage" || state.manageable,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () => new Map([[environmentId, config]]),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.updateSettings) as never,
}));

import { SettingsScopeProvider } from "./SettingsScopeContext";
import { ProjectVmSettings } from "./VmAccessSettings";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Desk",
});

function renderEditor(path: string, { manageable }: { manageable: boolean }) {
  state.manageable = manageable;
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValue(AsyncResult.success(config.settings));
  return render(
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      <ProjectVmSettings />
    </SettingsScopeProvider>,
    { router: path },
  );
}

it("fills in the host from a blocked-request link and adds it only when the user does", async () => {
  await using screen = await renderEditor("/settings/projects?vmAllowHost=pypi.org", {
    manageable: true,
  });
  const input = screen.getByRole("textbox", { name: "Host to allow" });
  await expect.element(input).toHaveValue("pypi.org");
  expect(state.updateSettings).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add", exact: true }).click();

  await vi.waitFor(() =>
    expect(state.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        input: {
          patch: {
            projectSettingsOverrides: {
              [projectId]: { vmNetworkAllowlist: ["pypi.org"], vmNetworkDownloadHosts: [] },
            },
          },
        },
      }),
    ),
  );
  await expect.element(input).toHaveValue("");
  // A reload must not offer the used-up host again.
  await vi.waitFor(() =>
    expect(screen.router?.state.location.search).not.toHaveProperty("vmAllowHost"),
  );
});

it("adds a known npm registry as download only in one click", async () => {
  await using screen = await renderEditor("/settings/projects?vmAllowHost=registry.npmjs.org", {
    manageable: true,
  });
  await screen.getByRole("button", { name: "Add as download only" }).click();
  // A project that sets either list has both, so the environment's hosts don't mix in.
  await vi.waitFor(() =>
    expect(state.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          patch: {
            projectSettingsOverrides: {
              [projectId]: {
                vmNetworkAllowlist: [],
                vmNetworkDownloadHosts: [{ host: "registry.npmjs.org", registry: "npm" }],
              },
            },
          },
        },
      }),
    ),
  );
});

it("shows the allowlist read-only to a connection that can't manage providers", async () => {
  await using screen = await renderEditor("/settings/projects", { manageable: false });

  // Once for the allowlist and once for the credentials.
  await expect
    .element(
      screen.getByText("This connection lacks permission to change VM settings on Desk.").first(),
    )
    .toBeVisible();
  await expect.element(screen.getByRole("textbox", { name: "Host to allow" })).toBeDisabled();
  await expect.element(screen.getByRole("textbox", { name: "Host", exact: true })).toBeDisabled();
});

it("saves a PyPI token as basic auth for __token__ and shows it without the secret", async () => {
  await using screen = await renderEditor("/settings/projects", { manageable: true });

  await screen.getByRole("textbox", { name: "Host", exact: true }).fill("PyPI.Example.com");
  await screen.getByRole("textbox", { name: "Secret" }).fill("pypi-AgEI");
  await screen.getByRole("button", { name: "Add credential" }).click();

  await vi.waitFor(() =>
    expect(state.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        input: {
          patch: {
            projectSettingsOverrides: {
              [projectId]: {
                vmNetworkCredentials: {
                  "pypi.example.com": { scheme: "basic", name: "__token__", value: "pypi-AgEI" },
                },
              },
            },
          },
        },
      }),
    ),
  );
  await expect.element(screen.getByRole("textbox", { name: "Secret" })).toHaveValue("");
});
