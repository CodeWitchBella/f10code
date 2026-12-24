import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import type { EnvironmentPresentation } from "../../state/environments";

const environmentId = EnvironmentId.make("vm-host");
const FIX_COMMAND = 'sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"';
const INSTALL =
  '"$(flatpak info --show-location app.f10code.F10Code//stable)/files/libexec/f10-vm/f10-vm-launch" broker install';
const hostConfig = Schema.decodeSync(ServerConfig)({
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
  settings: { vm: { vmRequireIsolation: true } },
  vmAvailability: {
    available: true,
    // Required, a host without subids refuses every VM.
    isolation: { reason: "subids-missing", fix: { type: "subids", first: 100_000 } },
  },
});
const decodeConfig = Schema.decodeSync(ServerConfig);
const encodedHostConfig = Schema.encodeSync(ServerConfig)(hostConfig);
const sandboxConfig = (vmAvailability: unknown) =>
  decodeConfig({ ...encodedHostConfig, sandboxMode: true, vmAvailability });
const helperMissing = sandboxConfig({
  available: false,
  reason: "flatpak-sandbox",
  broker: { problem: "missing", detail: "Could not connect.", installBranch: "stable" },
});
const helperReady = sandboxConfig({ available: true, isolation: { level: "isolated" } });
const state = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  refreshProviders: vi.fn(),
  removeVmSetup: vi.fn(),
  sandbox: null as "missing" | "ready" | null,
  canRemove: true,
  limited: new Set<string>(),
}));
const configNow = () =>
  state.sandbox === "missing"
    ? helperMissing
    : state.sandbox === "ready"
      ? helperReady
      : hostConfig;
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
    get serverConfig() {
      return configNow();
    },
  },
];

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
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (id: string | null) => id !== null && !state.limited.has(id),
  useEnvironmentsWithScope: () =>
    new Set(environments.map((each) => each.environmentId).filter((id) => !state.limited.has(id))),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: () => new Map([[environmentId, configNow()]]),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: { readonly label: string }) =>
    command.label === "environment-data:server:remove-vm-setup"
      ? state.removeVmSetup
      : command.label.includes("refresh-providers")
        ? state.refreshProviders
        : state.updateSettings) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  const denied = Atom.make(false);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      removeVmSetup: {
        ...actual.serverEnvironment.removeVmSetup,
        permissionAtom: () => (state.canRemove ? allowed : denied),
      },
    },
  };
});

import { SettingsScopeProvider } from "./SettingsScopeContext";
import { VmThreadsSettingsPanel } from "./VmIsolationSettings";

function renderPanel() {
  return render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VmThreadsSettingsPanel />
    </SettingsScopeProvider>,
  );
}

it("asks before letting VMs run contained, and shows how to isolate them", async () => {
  state.sandbox = null;
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValue(AsyncResult.success(hostConfig.settings));
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <VmThreadsSettingsPanel />
    </SettingsScopeProvider>,
  );

  await expect
    .element(screen.getByText("VMs can't start on this server.", { exact: false }))
    .toBeVisible();
  await expect.element(screen.getByText(FIX_COMMAND, { exact: false })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Remove VM setup" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  const toggle = screen.getByRole("switch", { name: "Require isolation for VMs" });
  await expect.element(toggle).toBeChecked();

  await userEvent.click(toggle);
  await screen.getByRole("button", { name: "Cancel" }).click();
  await expect.element(screen.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(state.updateSettings).not.toHaveBeenCalled();

  await userEvent.click(toggle);
  await screen.getByRole("button", { name: "Allow contained VMs" }).click();
  await vi.waitFor(() =>
    expect(state.updateSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId,
        input: { patch: { vm: { vmRequireIsolation: false } } },
      }),
    ),
  );
});

it("shows a sandboxed server without its VM helper the install command", async () => {
  state.sandbox = "missing";
  state.canRemove = true;
  state.refreshProviders.mockReset();
  state.refreshProviders.mockResolvedValue(AsyncResult.success({ providers: [] }));
  await using screen = await renderPanel();

  await expect
    .element(screen.getByText("which isn't installed or doesn't answer.", { exact: false }))
    .toBeVisible();
  // A browser client runs the command on the server's machine, which it names.
  await expect
    .element(
      screen.getByText("run this in a terminal on Desk, outside F10 Code:", { exact: false }),
    )
    .toBeVisible();
  await expect.element(screen.getByText(INSTALL, { exact: false })).toBeVisible();

  // Sandbox mode runs every launch in an isolated VM: nothing to switch.
  for (const name of [
    "Require isolation for VMs",
    "Run agents only in VM threads",
    "Start every new worktree as a VM thread",
  ]) {
    await expect.element(screen.getByRole("switch", { name })).not.toBeInTheDocument();
  }

  await screen.getByRole("button", { name: "Check again" }).click();
  await vi.waitFor(() =>
    expect(state.refreshProviders).toHaveBeenCalledWith({
      environmentId,
      input: { modelCatalogOnly: true },
    }),
  );

  // Nothing answers to remove it; the script install left on the host does.
  await expect.element(screen.getByRole("button", { name: "Remove VM setup" })).toBeDisabled();
  await expect
    .element(screen.getByText("~/.local/share/f10code-vm/uninstall", { exact: false }))
    .toBeVisible();
});

it("removes a sandboxed server's VM setup once confirmed", async () => {
  state.sandbox = "ready";
  state.canRemove = true;
  state.removeVmSetup.mockReset();
  state.removeVmSetup.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await renderPanel();

  await screen.getByRole("button", { name: "Remove VM setup" }).click();
  const dialog = screen.getByRole("alertdialog");
  await expect
    .element(dialog.getByText("The VM helper is uninstalled from Desk.", { exact: false }))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect.element(screen.getByRole("alertdialog")).not.toBeInTheDocument();
  expect(state.removeVmSetup).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Remove VM setup" }).click();
  await screen.getByRole("alertdialog").getByRole("button", { name: "Remove VM setup" }).click();
  await vi.waitFor(() =>
    expect(state.removeVmSetup).toHaveBeenCalledWith({ environmentId, input: {} }),
  );
});

it("offers Remove VM setup only to a connection that may change VM settings", async () => {
  state.sandbox = "ready";
  state.canRemove = false;
  await using screen = await renderPanel();

  await expect.element(screen.getByRole("button", { name: "Remove VM setup" })).toBeDisabled();
});

// regression: one machine that refuses changes locked the switches of every machine.
it("writes an MCP server's switch to its own machine, beside one that refuses changes", async () => {
  state.sandbox = "ready";
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValue(AsyncResult.success(hostConfig.settings));
  const mcpServers = {
    docs: { transport: { type: "stdio" as const, command: "npx", args: ["docs"], env: [] } },
  };
  const machine = (id: string, label: string): EnvironmentPresentation => ({
    ...environments[0]!,
    environmentId: EnvironmentId.make(id),
    label,
    serverConfig: decodeConfig({
      ...encodedHostConfig,
      environment: { ...encodedHostConfig.environment, environmentId: id, label },
      settings: { mcpServers },
      vmAvailability: { available: true, isolation: { level: "isolated" } },
    }),
  });
  using _machines = {
    [Symbol.dispose]: () => {
      environments.length = 1;
      state.limited.clear();
    },
  };
  environments.push(machine("vm-laptop", "Laptop"), machine("vm-shared", "Shared"));
  state.limited.add("vm-shared");
  await using screen = await renderPanel();

  const docsOn = (label: string) =>
    screen.getByRole("list", { name: label }).getByRole("switch", { name: /docs/ });
  await expect.element(docsOn("Shared")).toBeDisabled();
  await docsOn("Laptop").click();
  await vi.waitFor(() =>
    expect(state.updateSettings.mock.calls.map(([call]) => call)).toEqual([
      {
        environmentId: "vm-laptop",
        input: {
          patch: { mcpServers: { docs: expect.objectContaining({ vmThreads: true }) } },
        },
      },
    ]),
  );
});
