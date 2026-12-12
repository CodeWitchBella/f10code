import type { ServerSshKey } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { AppSshKeyView } from "./AppSshKeySettings";

const key = (hostAgentConnected: boolean): ServerSshKey => ({
  publicKey: "ssh-ed25519 AAAAC3NzaTEST f10code",
  hostAgentConnected,
  hostAgentGrantCommand: "flatpak override --user --socket=ssh-auth app.f10code.F10Code",
  hostAgentRevokeCommand: "flatpak override --user --nosocket=ssh-auth app.f10code.F10Code",
});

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
    const command = hostAgentConnected
      ? sshKey.hostAgentRevokeCommand
      : sshKey.hostAgentGrantCommand;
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
