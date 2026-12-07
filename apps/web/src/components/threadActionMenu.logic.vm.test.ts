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
});
