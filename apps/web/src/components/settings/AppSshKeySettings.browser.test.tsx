import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSshKey } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { serverEnvironment } from "../../state/server";
import { AppSshKeySettings, AppSshKeyView } from "./AppSshKeySettings";

const key = (hostAgentConnected: boolean): ServerSshKey => ({
  publicKey: "ssh-ed25519 AAAAC3NzaTEST f10code",
  hostAgentConnected,
});
const GRANT = "flatpak override --user --socket=ssh-auth app.f10code.F10Code";
const REVOKE = "flatpak override --user --nosocket=ssh-auth app.f10code.F10Code";

it.each([
  { machine: null, hostAgentConnected: false, prompt: "Run this in a terminal on this computer" },
  {
    machine: "workstation",
    hostAgentConnected: true,
    prompt: "To stop, run this in a terminal on",
  },
])(
  "shows the app key and the host agent command (connected: $hostAgentConnected)",
  async ({ machine, hostAgentConnected, prompt }) => {
    const sshKey = key(hostAgentConnected);
    await using screen = await render(
      <AppSshKeyView allowed state={{ kind: "ready", key: sshKey }} machine={machine} />,
    );

    await expect.element(screen.getByText(sshKey.publicKey)).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Add to GitHub" }))
      .toHaveAttribute("href", "https://github.com/settings/ssh/new");
    await expect.element(screen.getByText(prompt, { exact: false })).toBeVisible();
    const command = hostAgentConnected ? REVOKE : GRANT;
    await expect.element(screen.getByText(command, { exact: false })).toBeVisible();
  },
);

it("says when the server keeps its own SSH setup", async () => {
  await using screen = await render(
    <AppSshKeyView allowed state={{ kind: "none" }} machine={null} />,
  );

  await expect.element(screen.getByText("This server uses its own SSH setup.")).toBeVisible();
  await expect.element(screen.getByText("Host SSH agent")).not.toBeInTheDocument();
});

it("reads the key through the guarded query", async () => {
  const environmentId = EnvironmentId.make("sandboxed");
  const sshKey = key(false);
  const registry = AtomRegistry.make({
    initialValues: [
      [serverEnvironment.getSshKey.permissionAtom(environmentId), true],
      [serverEnvironment.sshKey({ environmentId, input: {} }), AsyncResult.success(sshKey)],
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <AppSshKeySettings environmentId={environmentId} machine={null} />
    </RegistryContext>,
  );

  await expect.element(screen.getByText(sshKey.publicKey)).toBeVisible();
  await expect.element(screen.getByText(GRANT, { exact: false })).toBeVisible();
});
