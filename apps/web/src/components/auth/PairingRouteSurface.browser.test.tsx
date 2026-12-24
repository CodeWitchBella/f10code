import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  peekPairingTokenFromUrl: () => null,
  stripPairingTokenFromUrl: () => undefined,
  submitServerAuthCredential: () => Promise.resolve(),
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({ host: "backend.example.com", token: "one-time", label: "" }),
}));

import { HostedPairingRouteSurface } from "./PairingRouteSurface";

it("never sends a link's pairing token to the backend it names", async () => {
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText(/F10 only connects end-to-end encrypted/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open app" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Add backend" }).query()).toBeNull();
  expect(state.connect).not.toHaveBeenCalled();
});
