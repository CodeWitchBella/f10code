import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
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

/** Adds a machine with these settings to the page until disposed. */
function addMachine(id: string, label: string, settings: unknown, extra: object = {}) {
  environments.push({
    ...environments[0]!,
    environmentId: EnvironmentId.make(id),
    label,
    serverConfig: decodeConfig({
      ...encodedHostConfig,
      environment: { ...encodedHostConfig.environment, environmentId: id, label },
      settings: settings as typeof encodedHostConfig.settings,
      vmAvailability: { available: true, isolation: { level: "isolated" } },
      ...extra,
    }),
  });
}
const forgetMachines = {
  [Symbol.dispose]: () => {
    environments.length = 1;
    state.limited.clear();
  },
};

// regression: one machine that refuses changes locked the switches of every machine.
it("writes an MCP server's switch to its own machine, beside one that refuses changes", async () => {
  state.sandbox = "ready";
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValue(AsyncResult.success(hostConfig.settings));
  const mcpServers = {
    docs: { transport: { type: "stdio" as const, command: "npx", args: ["docs"], env: [] } },
  };
  using _machines = forgetMachines;
  addMachine("vm-laptop", "Laptop", { mcpServers });
  addMachine("vm-shared", "Shared", { mcpServers });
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

// regression: removing a key wrote the first machine's list to every machine.
it("removes an SSH key from its own machine, beside one that refuses changes", async () => {
  state.sandbox = "ready";
  const key = (name: string) => ({
    publicKey: `ssh-ed25519 ${name}`,
    fingerprint: `SHA256:${name}`,
  });
  const [desk1, desk2, laptop, shared] = ["desk1", "desk2", "laptop", "shared"].map(key);
  const withKeys = (...editorSshKeys: ReadonlyArray<unknown>) => ({ vm: { editorSshKeys } });
  using _machines = forgetMachines;
  addMachine("vm-desk", "Tower", withKeys(desk1, desk2), { vmEditorSsh: true });
  addMachine("vm-laptop", "Laptop", withKeys(laptop), { vmEditorSsh: true });
  addMachine("vm-shared", "Shared", withKeys(shared), { vmEditorSsh: true });
  state.limited.add("vm-shared");
  state.updateSettings.mockReset();
  state.updateSettings.mockResolvedValueOnce(
    AsyncResult.success({
      ...hostConfig.settings,
      vm: { ...hostConfig.settings.vm, editorSshKeys: [desk2] },
    }),
  );
  state.updateSettings.mockResolvedValue(AsyncResult.success(hostConfig.settings));
  await using screen = await renderPanel();

  const row = (label: string, name: string) =>
    screen.getByRole("list", { name: label }).getByRole("listitem").filter({ hasText: name });
  await expect
    .element(row("Shared", "shared").getByRole("button", { name: "Remove" }))
    .toBeDisabled();
  await expect.element(row("Laptop", "laptop")).toBeVisible();
  await row("Tower", "desk1").getByRole("button", { name: "Remove" }).click();
  await expect.element(row("Tower", "desk1")).not.toBeInTheDocument();
  // The settings stream still has both; the next removal keeps the first one removed.
  await row("Tower", "desk2").getByRole("button", { name: "Remove" }).click();
  await expect.element(row("Tower", "desk2")).not.toBeInTheDocument();
  expect(state.updateSettings.mock.calls.map(([call]) => call)).toEqual([
    { environmentId: "vm-desk", input: { patch: { vm: { editorSshKeys: [desk2] } } } },
    { environmentId: "vm-desk", input: { patch: { vm: { editorSshKeys: [] } } } },
  ]);
});
