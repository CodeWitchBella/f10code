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
      "the kernel is missing",
      { availability: { available: false, reason: "kernel-missing", detail: "/vm/vmlinux" } },
      "The VM kernel is missing: /vm/vmlinux",
    ],
    [
      "Firecracker is missing",
      { availability: { available: false, reason: "firecracker-missing" } },
      "Firecracker is missing on this server.",
    ],
    [
      "a host tool is missing",
      { availability: { available: false, reason: "host-tool-missing", detail: "mkfs.ext4" } },
      "VM threads need mkfs.ext4 on this server.",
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
    [{ status: "running" }, "Running"],
    [{ status: "starting" }, "Starting"],
    [{ status: "stopping" }, "Stopping"],
    [{ status: "stopped" }, "Stopped"],
    [{ status: "absent" }, "Not created"],
    [
      { status: "stopped", failure: { stage: "exited", message: "guest panicked" } },
      "Stopped unexpectedly",
    ],
    [{ status: "absent", failure: { stage: "disk", message: "no space" } }, "Failed to start"],
    // A boot clears the failure, so a live VM never shows one.
    [{ status: "starting", failure: { stage: "connect", message: "timed out" } }, "Starting"],
  ] satisfies ReadonlyArray<readonly [VmState, string]>)("labels %j as %s", (state, label) => {
    expect(resolveVmStatus(state).label).toBe(label);
  });

  it("names no status until the server reports one", () => {
    expect(resolveVmStatus(undefined).label).toBeNull();
  });

  it("carries the server's failure message", () => {
    expect(
      resolveVmStatus({
        status: "stopped",
        failure: { stage: "exited", message: "guest panicked" },
      }).failure,
    ).toBe("guest panicked");
    expect(resolveVmStatus({ status: "running" }).failure).toBeNull();
  });
});
