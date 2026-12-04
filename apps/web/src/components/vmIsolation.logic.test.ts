import type { VmAvailability, VmState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveVmStatus, resolveVmWorkspaceOption } from "./vmIsolation.logic";

describe("resolveVmWorkspaceOption", () => {
  const ready = {
    availability: { available: true } satisfies VmAvailability,
    projectIsGitRepo: true,
    provider: { displayName: "Claude", supportsVmIsolation: true },
    multipleModels: false,
    selected: false,
  };

  it("hides VM where the server predates it or can never run one", () => {
    const never: ReadonlyArray<VmAvailability | undefined> = [
      undefined,
      { available: false, reason: "unsupported-platform" },
      { available: false, reason: "kvm-unavailable", detail: "/dev/kvm" },
    ];
    for (const availability of never) {
      expect(resolveVmWorkspaceOption({ ...ready, availability })).toBeNull();
    }
  });

  it("keeps a chosen VM on show, disabled, where the server can't run one", () => {
    // The send then refuses instead of quietly starting a host worktree.
    expect(
      resolveVmWorkspaceOption({
        ...ready,
        selected: true,
        availability: { available: false, reason: "kvm-unavailable" },
      }),
    ).toEqual({
      disabledReason: "VM threads need KVM, and /dev/kvm is not available on this server.",
    });
    expect(resolveVmWorkspaceOption({ ...ready, selected: true, availability: undefined })).toEqual(
      { disabledReason: "This server can't run VM threads." },
    );
  });

  it.each([
    ["the server, project and provider can run one", {}, null],
    [
      "the root filesystem image is missing",
      { availability: { available: false, reason: "rootfs-missing", detail: "/vm/rootfs.ext4" } },
      "The VM root filesystem image is missing: /vm/rootfs.ext4",
    ],
    [
      "the project folder is not a repository",
      { projectIsGitRepo: false },
      "VM threads need the project folder to be a Git repository.",
    ],
    [
      "the provider can't run in a VM",
      { provider: { displayName: "Codex", supportsVmIsolation: false } },
      "Codex can't run VM threads.",
    ],
    [
      "the provider predates VM support",
      { provider: { displayName: "Codex" } },
      "Codex can't run VM threads.",
    ],
    ["no provider is selected", { provider: null }, "The selected provider can't run VM threads."],
    [
      // Each model of a multiple-model send starts its own thread, and the send must not quietly
      // start them as host worktrees.
      "several models are selected",
      { multipleModels: true, selected: true },
      "VM threads start with one model. Choose a single model to send.",
    ],
  ] as const)("when %s, offers VM with its disabled reason", (_case, change, disabledReason) => {
    expect(resolveVmWorkspaceOption({ ...ready, ...change })).toEqual({ disabledReason });
  });
});

describe("resolveVmStatus", () => {
  it.each([
    [
      { status: "stopped", failure: { stage: "exited", message: "guest panicked" } },
      true,
      "Stopped unexpectedly",
    ],
    [
      { status: "absent", failure: { stage: "disk", message: "no space" } },
      false,
      "Failed to start",
    ],
    // A boot clears the failure, so a live VM never shows one.
    [
      { status: "starting", failure: { stage: "connect", message: "timed out" } },
      false,
      "Starting",
    ],
    // Without a disk, only the thread's history tells a deleted VM from one not made yet.
    [{ status: "absent" }, false, "Not created"],
    [{ status: "absent" }, true, "Deleted"],
  ] satisfies ReadonlyArray<readonly [VmState, boolean, string]>)(
    "labels %j (a turn ran: %s) as %s",
    (state, ranTurn, label) => {
      expect(resolveVmStatus(state, { ranTurn }).label).toBe(label);
    },
  );

  it("names no status until the server reports one", () => {
    expect(resolveVmStatus(undefined, { ranTurn: true }).label).toBeNull();
  });

  it("carries the server's failure message", () => {
    expect(
      resolveVmStatus(
        { status: "stopped", failure: { stage: "exited", message: "guest panicked" } },
        { ranTurn: true },
      ).failure,
    ).toBe("guest panicked");
    expect(resolveVmStatus({ status: "running" }, { ranTurn: true }).failure).toBeNull();
  });
});
