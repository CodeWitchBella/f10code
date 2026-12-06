import { describe, expect, it } from "vite-plus/test";

import { buildThreadActionMenuItems, type ThreadActionMenuState } from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  branch: null,
  projectFilter: null,
  isPinned: false,
  isSettled: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  canSnoozeNow: true,
  isRegeneratingTitle: false,
  isRunning: false,
  hasCompletedRun: true,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

describe("buildThreadActionMenuItems", () => {
  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isSnoozed: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("disables archive, moving and turning into a project while the thread is running", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      canTurnIntoProject: true,
      canContinueElsewhere: true,
    });
    expect(items.find((item) => item.id === "archive")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "turn-into-project")?.disabled).toBe(true);
    expect(items.find((item) => item.id === "continue-elsewhere")?.disabled).toBe(true);
    // The server refuses to stop or delete a VM its agent is working in.
    const running = buildThreadActionMenuItems({
      ...baseState,
      isRunning: true,
      vmThread: true,
      canStopVm: true,
      canDeleteVm: true,
    });
    expect(running.find((item) => item.id === "stop-vm")?.disabled).toBe(true);
    expect(running.find((item) => item.id === "delete-vm")?.disabled).toBe(true);
  });

  it("offers Stop VM and Delete VM on VM threads and keeps host-only actions off them", () => {
    const ids = (state: Partial<ThreadActionMenuState>) =>
      buildThreadActionMenuItems({ ...baseState, ...state }).map((item) => item.id);
    expect(ids({ canDeleteVm: true, canStopVm: true })).not.toContain("delete-vm");
    expect(ids({ canDeleteVm: true, canStopVm: true })).not.toContain("stop-vm");
    expect(ids({ vmThread: true })).not.toContain("delete-vm");
    expect(ids({ vmThread: true })).not.toContain("stop-vm");
    const items = buildThreadActionMenuItems({
      ...baseState,
      vmThread: true,
      canStopVm: true,
      canDeleteVm: true,
      canMoveWorkspace: true,
      canContinueElsewhere: true,
    });
    // Stop VM ends only what runs in the VM, or what a hibernated one saved: the disk stays.
    expect(items.find((item) => item.id === "stop-vm")).toMatchObject({
      disabled: false,
      separatorBefore: true,
    });
    expect(items.find((item) => item.id === "stop-vm")?.destructive).toBeUndefined();
    expect(items.find((item) => item.id === "delete-vm")).toMatchObject({
      destructive: true,
      disabled: false,
      separatorBefore: false,
    });
    for (const id of ["move-workspace", "continue-elsewhere"]) {
      expect(items.find((item) => item.id === id)).toMatchObject({
        disabled: true,
        detail: "Not available in VM threads",
      });
    }
    // The project folder is not a VM thread's workspace.
    const copy = items.find((item) => item.id === "copy")?.children?.map((child) => child.id);
    expect(copy).not.toContain("copy-path");
  });

  it.each([
    ["while the thread is running", { isRunning: true }],
    ["before any run has completed", { hasCompletedRun: false }],
  ])("omits mark unread %s", (_, overrides) => {
    const items = buildThreadActionMenuItems({ ...baseState, ...overrides });
    expect(items.map((item) => item.id)).not.toContain("mark-unread");
  });

  it("disables only rename where no inline title editor exists", () => {
    const items = buildThreadActionMenuItems({ ...baseState, canRename: false });
    expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(["rename"]);
  });
});
