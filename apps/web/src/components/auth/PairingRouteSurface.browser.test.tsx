import { expect, it, onTestFinished, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", async () => ({
  peekPairingTokenFromUrl: () => null,
  stripPairingTokenFromUrl: (await import("../../environments/primary/auth"))
    .stripPairingTokenFromUrl,
  submitServerAuthCredential: () => Promise.resolve(),
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({ host: "backend.example.com", token: "one-time", label: "" }),
}));

import { HostedPairingRouteSurface } from "./PairingRouteSurface";

it("never sends a link's pairing token to the backend it names, and drops it from the address", async () => {
  const before = window.location.href;
  const link = new URL(before);
  link.searchParams.set("host", "backend.example.com");
  link.hash = "token=one-time";
  window.history.replaceState(null, "", link);
  onTestFinished(() => window.history.replaceState(null, "", before));

  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText(/F10 only connects end-to-end encrypted/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open app" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Add backend" }).query()).toBeNull();
  expect(window.location.href).toContain("host=backend.example.com");
  expect(window.location.href).not.toContain("one-time");
  expect(state.connect).not.toHaveBeenCalled();
});
