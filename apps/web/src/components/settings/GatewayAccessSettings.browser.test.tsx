import { AuthGrantScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RtcGatewaySettings, RtcGatewayStatus } from "@t3tools/contracts/rtcAuth";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import { requestedGatewayPairingAtom } from "~/state/gatewayPairing";
import type { AccessClientSession } from "@t3tools/client-runtime/environment-access";
import { GatewayDevicesSettings } from "./GatewayDevicesSettings";
import { GatewayWebhookSettings } from "./GatewayWebhookSettings";
import { RtcRemoteAccessForm } from "./RtcRemoteAccessSettings";

const environmentId = EnvironmentId.make("gateway-env");

const device = (id: string): AccessClientSession => ({
  sessionId: AuthSessionId.make(id),
  subject: "pairing",
  scopes: [...AuthGrantScope.literals],
  method: "dpop-access-token",
  client: { deviceType: "unknown" },
  issuedAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2999-01-01T00:00:00.000Z",
  lastConnectedAt: null,
  connected: true,
  current: true,
  transport: "rtc",
});

describe("GatewayDevicesSettings", () => {
  it("opens the pairing dialog the command palette asked for", async () => {
    appAtomRegistry.set(requestedGatewayPairingAtom, environmentId);
    await using screen = await render(
      <AppAtomRegistryProvider>
        <GatewayDevicesSettings
          environmentId={environmentId}
          pairingLinks={[]}
          clientSessions={[device("me")]}
          isLoading={false}
          error={null}
          canWrite
          delegatableScopes={[...AuthGrantScope.literals]}
          guests={0}
        />
      </AppAtomRegistryProvider>,
    );

    await expect
      .element(screen.getByRole("heading", { name: "Pair a device (end-to-end encrypted)" }))
      .toBeVisible();
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(appAtomRegistry.get(requestedGatewayPairingAtom)).toBeNull();
  });
});

describe("RtcRemoteAccessForm", () => {
  it("is read only for a device without every permission", async () => {
    const status: RtcGatewayStatus = {
      enabled: true,
      configured: true,
      subscription: "live",
      mailboxes: 2,
      liveChannels: 1,
      fence: "none",
      warnings: ["node_crash_loop", "node_incompatible", "gateway_behind"],
      gatewayVersion: "0.1.0",
    };
    const settings: RtcGatewaySettings = {
      remoteEnabled: true,
      ntfyUrl: "https://ntfy.example",
      ntfyTokenSet: true,
      topicPrefix: "prefix",
      topicPrefixLocked: true,
      webAppUrl: "https://f10.example",
      stunUrl: "stun:stun.example",
      hooksListen: "",
    };
    await using screen = await render(
      <RtcRemoteAccessForm
        environmentId={environmentId}
        status={status}
        settings={settings}
        canEditSettings={false}
        canTest
        gatewayOutdated={undefined}
        releaseTrack="nightly"
        webAppUrlSuggestion={null}
        onUnsaved={() => {}}
        onSaved={() => {}}
      />,
    );

    await expect.element(screen.getByText(/^Read only/)).toBeVisible();
    await expect.element(screen.getByLabelText("ntfy server")).toBeDisabled();
    await expect.element(screen.getByText(/f10-gateway devices/)).toBeVisible();
    await expect.element(screen.getByText(/^None: the server runs without a fence/)).toBeVisible();
    // A compromised server can cause these, so they name no installer that could bring back an old gateway.
    await expect.element(screen.getByText(/run f10 status on the host/).first()).toBeVisible();
    await expect.element(screen.getByText(/dl\.f10code\.app/)).not.toBeInTheDocument();
    await expect.element(screen.getByText(/^The gateway is older than the server\./)).toBeVisible();
  });
});

describe("GatewayWebhookSettings", () => {
  const settings: RtcGatewaySettings = {
    remoteEnabled: false,
    ntfyUrl: "",
    ntfyTokenSet: false,
    topicPrefix: "",
    topicPrefixLocked: false,
    webAppUrl: "",
    stunUrl: "",
    hooksListen: "127.0.0.1:8787",
    hooksPublicUrl: "https://hooks.example.com",
  };

  it("shows the state to a device that can't change it", async () => {
    await using screen = await render(
      <GatewayWebhookSettings
        environmentId={environmentId}
        webhooks={{ state: "failed", error: "in_use" }}
        settings={settings}
        canEditSettings={false}
        onSaved={() => {}}
        onUnsaved={() => {}}
      />,
    );
    await expect.element(screen.getByText(/^Another program uses this address/)).toBeVisible();
    await expect.element(screen.getByLabelText("Listen address")).toBeDisabled();
    await expect
      .element(screen.getByLabelText("Public address"))
      .toHaveValue("https://hooks.example.com");
    expect(screen.getByRole("button").query()).toBeNull();
  });

  it("under a policy without webhook tasks, a saved listener can only be cleared", async () => {
    await using screen = await render(
      <GatewayWebhookSettings
        environmentId={environmentId}
        webhooks={{ state: "blocked" }}
        settings={settings}
        canEditSettings
        onSaved={() => {}}
        onUnsaved={() => {}}
      />,
    );
    await expect.element(screen.getByText(/policy turns webhook tasks off/)).toBeVisible();
    await expect.element(screen.getByLabelText("Listen address")).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Turn off" })).toBeEnabled();
  });
});
