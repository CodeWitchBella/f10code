import type { VmAvailability, VmState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveVmImageStatus,
  resolveVmStatus,
  resolveVmWorkspaceOption,
} from "./vmIsolation.logic";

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
    [
      // VM starts refuse an image they can't update; a failed update is retried by the next one.
      "the image is out of date and can't be updated",
      { availability: { available: true, image: { status: "outdated", detail: "podman" } } },
      "The VM image is out of date, and updating it needs podman on this server.",
    ],
    [
      "the image is being updated",
      { availability: { available: true, image: { status: "updating" } } },
      null,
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
    [{ status: "stopped" }, true, "Stopped"],
    [{ status: "stopped", hibernated: true }, true, "Hibernated"],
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

  it("says when a start waits for the VM image", () => {
    expect(
      resolveVmStatus({ status: "starting", waitingFor: "image" }, { ranTurn: true }).description,
    ).toBe("Updating the VM image first. The VM starts once it's ready.");
  });
});

describe("resolveVmImageStatus", () => {
  it("says nothing while the image is current or the user's own", () => {
    expect(resolveVmImageStatus({ available: true })).toBeNull();
  });

  it("reports an update in progress as no problem, and a failed or blocked one as one", () => {
    expect(resolveVmImageStatus({ available: true, image: { status: "updating" } })).toEqual({
      message: "Updating the VM image. VMs start once it's ready.",
      problem: false,
    });
    expect(
      resolveVmImageStatus({
        available: true,
        image: { status: "failed", detail: "`podman` exited with code 125." },
      }),
    ).toEqual({
      message:
        "Updating the VM image failed: `podman` exited with code 125. build.log in the images folder has the details. Starting a VM tries again.",
      problem: true,
    });
    expect(
      resolveVmImageStatus({ available: true, image: { status: "outdated", detail: "podman" } }),
    ).toEqual({
      message: "The VM image is out of date, and updating it needs podman on this server.",
      problem: true,
    });
  });
});
