import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { useCommandPaletteMount, useCommandPaletteStore } from "../commandPaletteStore";
import { useThemeEditorStore } from "../components/settings/themeEditorStore";
import { gatewayPairingTarget, pairableGatewayEnvironments } from "../state/gatewayPairing";
import { installCommandPaletteCommands } from "./commandPaletteCommands";

const keybindings = compileResolvedKeybindingsConfig([
  { key: "mod+k", command: "commandPalette.toggle" },
  { key: "mod+alt+shift+t", command: "themeEditor.toggle" },
  { key: "mod+u", command: "usage.open" },
]);

function MountedPalette() {
  useCommandPaletteMount();
  return null;
}

function setup() {
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  useThemeEditorStore.setState(useThemeEditorStore.getInitialState(), true);
}

describe("command palette shortcuts", () => {
  it("open the palette while it is mounted, keep it open on repeat, and it closes when it unmounts", async () => {
    setup();
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    await using screen = await render(<MountedPalette />, { router: "/" });
    using commands = new DisposableStack();
    commands.defer(
      installCommandPaletteCommands(screen.router!, { keybindings: () => keybindings }),
    );

    await userEvent.keyboard("{Control>}k{/Control}");
    expect(useCommandPaletteStore.getState().open).toBe(true);

    const repeatEvent = new KeyboardEvent("keydown", {
      key: "k",
      ctrlKey: true,
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(repeatEvent);
    expect(repeatEvent.defaultPrevented).toBe(true);
    expect(useCommandPaletteStore.getState().open).toBe(true);

    await screen.rerender(<div />);
    expect(useCommandPaletteStore.getState().open).toBe(false);
  });
});

// F8: the pairing shortcut targets the one connected gateway this device may pair on, or none.
describe("the pairing shortcut's target", () => {
  it("is the single connected gateway that grants access:write", () => {
    const [a, b, c] = ["gw-a", "gw-b", "direct"].map((id) => EnvironmentId.make(id));
    const gateway = {
      entry: { target: { _tag: "RtcConnectionTarget" } },
      connection: { phase: "connected" },
    };
    const presentations = new Map([
      [a!, gateway],
      [b!, gateway],
      [c!, { ...gateway, entry: { target: { _tag: "BearerConnectionTarget" } } }],
    ]) as unknown as Parameters<typeof pairableGatewayEnvironments>[0];
    const pairable = (writable: ReadonlyArray<EnvironmentId>) =>
      gatewayPairingTarget(
        pairableGatewayEnvironments(presentations, (id) => writable.includes(id)),
      );
    expect(pairable([a!, c!])).toBe(a);
    expect(pairable([a!, b!])).toBeNull();
  });
});
