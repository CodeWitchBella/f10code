import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  setPinnedSpy: vi.fn<(input: { environmentId: EnvironmentId; pinned: boolean }) => void>(),
}));

vi.mock(import("~/state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    primaryServerKeybindingsAtom: Atom.make([
      {
        command: "thread.pin",
        shortcut: {
          key: "p",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: true,
          modKey: false,
        },
      },
    ]),
  } as never;
});

vi.mock(
  import("~/connection/catalog"),
  () =>
    ({
      environmentCatalog: { setPinned: {} },
    }) as never,
);

vi.mock(import("~/state/use-atom-command"), () => ({
  useAtomCommand: (() => async (input: { environmentId: EnvironmentId; pinned: boolean }) => {
    mocks.setPinnedSpy(input);
    return { _tag: "Success" as const };
  }) as never,
}));

import "~/index.css";
import { render } from "../../test/render";
import type { EnvironmentOption } from "./BranchToolbar.logic";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";
import { BranchToolbarEnvModeSelector } from "./BranchToolbarEnvModeSelector";

const PRIMARY = EnvironmentId.make("env-primary");
const STUDIO = EnvironmentId.make("env-studio");
const VPS = EnvironmentId.make("env-vps");

function SelectorHarness({
  onEnvironmentChange,
}: {
  onEnvironmentChange: (environmentId: EnvironmentId) => void;
}) {
  const [pinnedIds, setPinnedIds] = useState<ReadonlySet<EnvironmentId>>(() => new Set([VPS]));
  mocks.setPinnedSpy.mockImplementation(({ environmentId, pinned }) => {
    setPinnedIds((current) => {
      const next = new Set(current);
      if (pinned) next.add(environmentId);
      else next.delete(environmentId);
      return next;
    });
  });
  const base: readonly EnvironmentOption[] = [
    {
      environmentId: PRIMARY,
      projectId: ProjectId.make("project-primary"),
      label: "This machine",
      machine: "laptop",
      isPrimary: true,
    },
    {
      environmentId: STUDIO,
      projectId: ProjectId.make("project-studio"),
      label: "Studio",
      machine: "desktop",
      isPrimary: false,
    },
    {
      environmentId: VPS,
      projectId: ProjectId.make("project-vps"),
      label: "VPS",
      machine: "server",
      isPrimary: false,
    },
  ];
  const availableEnvironments = base
    .map((env) => ({ ...env, pinned: pinnedIds.has(env.environmentId) }))
    .toSorted((left, right) => {
      if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
      if (left.environmentId === PRIMARY) return -1;
      if (right.environmentId === PRIMARY) return 1;
      return left.label.localeCompare(right.label);
    });

  return (
    <BranchToolbarEnvironmentSelector
      envLocked={false}
      environmentId={PRIMARY}
      availableEnvironments={availableEnvironments}
      onEnvironmentChange={onEnvironmentChange}
    />
  );
}

it("pins from an open selector without selecting or jumping rows, then reorders on reopen", async () => {
  mocks.setPinnedSpy.mockReset();
  const onEnvironmentChange = vi.fn();

  await using screen = await render(
    <SelectorHarness onEnvironmentChange={onEnvironmentChange} />,
    // Router is not used by the standalone selector control.
    { router: false },
  );

  const trigger = screen.getByRole("combobox", { name: "Run on" });
  await trigger.click();

  const optionLabels = () =>
    page
      .getByRole("option")
      .elements()
      .map((element) => element.textContent?.trim());

  await expect.poll(optionLabels).toEqual(["VPS", "This machine", "Studio"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  const pinStudio = document.querySelector<HTMLButtonElement>('button[title^="Pin Studio"]');
  expect(pinStudio).not.toBeNull();
  await userEvent.click(pinStudio!);

  // Pinning must not select the row, close the popup, or jump rows while the menu stays open.
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  expect(optionLabels()).toEqual(["VPS", "This machine", "Studio"]);

  await userEvent.keyboard("{Escape}");
  await trigger.click();

  await expect.poll(optionLabels).toEqual(["Studio", "VPS", "This machine"]);
  expect(document.querySelectorAll('[data-slot="select-separator"]')).toHaveLength(1);

  // Keyboard users can toggle pin on the highlighted row using the thread.pin shortcut.
  // Base UI focuses the highlighted row a moment after opening; keys sent before that only move focus.
  await expect.element(page.getByRole("option", { name: "This machine" })).toHaveFocus();
  await expect
    .element(page.getByRole("option", { name: "This machine" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{ArrowUp}");
  await expect
    .element(page.getByRole("option", { name: "VPS" }))
    .toHaveAttribute("data-highlighted", "");
  await userEvent.keyboard("{Alt>}{Shift>}p{/Shift}{/Alt}");
  expect(mocks.setPinnedSpy).toHaveBeenLastCalledWith({ environmentId: VPS, pinned: false });
  expect(onEnvironmentChange).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  await trigger.click();
  await expect.poll(optionLabels).toEqual(["Studio", "This machine", "VPS"]);
});

// A sandboxed server starts every launch in a VM, so its host choices read as the VMs they become.
it.each([
  {
    sandboxed: false,
    trigger: "Current checkout",
    options: ["Current checkout", "New worktree", "New VM", "VM on current checkout"],
  },
  {
    sandboxed: true,
    trigger: "VM on current checkout",
    options: ["VM on current checkout", "New VM"],
  },
])("labels workspace choices (sandboxed: $sandboxed)", async (row) => {
  const onEnvModeChange = vi.fn();
  await using screen = await render(
    <BranchToolbarEnvModeSelector
      envLocked={false}
      effectiveEnvMode="local"
      activeWorktreePath={null}
      onEnvModeChange={onEnvModeChange}
      vmSelected={false}
      vmOption={{ disabledReason: null, note: null }}
      hostWorkspacesRefused={false}
      sandboxed={row.sandboxed}
    />,
    // Router is not used by the standalone selector control.
    { router: false },
  );
  const trigger = screen.getByRole("combobox", { name: "Workspace" });
  await expect.element(trigger).toHaveTextContent(row.trigger);
  await trigger.click();
  await expect
    .poll(() =>
      page
        .getByRole("option")
        .elements()
        .map((element) => element.textContent?.trim()),
    )
    .toEqual(row.options);
  await page.getByRole("option", { name: "New VM" }).click();
  // The choice stays a worktree: the server makes it a VM, so the request is unchanged.
  expect(onEnvModeChange).toHaveBeenCalledWith(row.sandboxed ? "worktree" : "vm");
});

it("disables a sandboxed server's choices with the VM's reason", async () => {
  const reason = "VM threads need the project folder to be a Git repository.";
  await using screen = await render(
    <BranchToolbarEnvModeSelector
      envLocked={false}
      effectiveEnvMode="local"
      activeWorktreePath={null}
      onEnvModeChange={vi.fn()}
      vmSelected={false}
      vmOption={{ disabledReason: reason, note: reason }}
      hostWorkspacesRefused={false}
      sandboxed
    />,
    { router: false },
  );
  await screen.getByRole("combobox", { name: "Workspace" }).click();
  await expect
    .poll(() =>
      page
        .getByRole("option")
        .elements()
        .map((element) => [element.textContent?.trim(), element.getAttribute("aria-disabled")]),
    )
    .toEqual([
      [`VM on current checkout${reason}`, "true"],
      [`New VM${reason}`, "true"],
    ]);
});
