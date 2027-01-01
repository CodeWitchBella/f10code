import {
  resolveAgentsUnavailable,
  resolveHostThreadLock,
  resolveThreadFolders,
  resolveVmHostFix,
  resolveVmImageStatus,
  resolveVmIsolation,
  resolveVmUnavailableReason,
  vmBranchNotice,
} from "@t3tools/client-runtime/agents-unavailable";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { type VmAvailability, type VmState, vmWorkspaceCwd } from "@t3tools/contracts/vm";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveVmIsolationLevel,
  resolveVmStatus,
  resolveVmWorkspaceOption,
} from "./vmIsolation.logic";

const INSTALL =
  '"$(flatpak info --show-location app.f10code.F10Code//stable)/files/libexec/f10-vm/f10-vm-launch" broker install';

describe("a sandboxed server's host VM broker", () => {
  const sandboxed = (broker?: VmAvailability["broker"]): VmAvailability => ({
    available: false,
    reason: "flatpak-sandbox",
    ...(broker === undefined ? {} : { broker }),
  });

  it.each([
    [
      "not installed",
      sandboxed({ problem: "missing", detail: "Could not connect.", installBranch: "stable" }),
      "F10 Code runs in a sandbox and starts VMs through its VM helper on the host, which isn't installed or doesn't answer.",
    ],
    [
      // A dev server has no install command; the detail says why.
      "not installed, without an install command",
      sandboxed({ problem: "missing", detail: "Set T3CODE_VM_BROKER_SOCKET." }),
      "F10 Code runs in a sandbox and starts VMs through its VM helper on the host, which isn't installed or doesn't answer. Set T3CODE_VM_BROKER_SOCKET.",
    ],
    [
      "from another version",
      sandboxed({ problem: "other-version", detail: "Protocol 2.", installBranch: "stable" }),
      "The VM helper on the host is from another version of F10 Code. Restart the app, or install the helper again for this version.",
    ],
    [
      "for another home",
      sandboxed({ problem: "other-home", detail: "This server's home is /srv/f10 (T3CODE_HOME)." }),
      "The VM helper on the host runs VMs in another folder than this server's home. This server's home is /srv/f10 (T3CODE_HOME).",
    ],
    ["unknown", sandboxed(), "F10 Code runs in a sandbox and can't use its VM helper on the host."],
  ])("says what is wrong when it is %s", (_name, availability, reason) => {
    expect(resolveVmUnavailableReason(availability)).toBe(reason);
  });

  it("gives the install command, run on the server's machine", () => {
    const missing = sandboxed({ problem: "missing", installBranch: "stable" });
    expect(resolveVmHostFix(missing, null)).toEqual({
      prompt: "To install it, run this in a terminal on this computer, outside F10 Code:",
      command: INSTALL,
    });
    expect(resolveVmHostFix(missing, "Desk")).toEqual({
      prompt: "To install it, run this in a terminal on Desk, outside F10 Code:",
      command: INSTALL,
    });
    expect(
      resolveVmHostFix(sandboxed({ problem: "other-version", installBranch: "stable" }), "Desk"),
    ).toEqual({
      prompt: "To install it again, run this in a terminal on Desk, outside F10 Code:",
      command: INSTALL,
    });
  });

  it("gives no command where none fixes it", () => {
    expect(resolveVmHostFix(sandboxed({ problem: "missing" }), null)).toBeNull();
    expect(
      resolveVmHostFix(sandboxed({ problem: "missing", installBranch: "x$(id)" }), null),
    ).toBeNull();
    expect(
      resolveVmHostFix(sandboxed({ problem: "other-home", detail: "Moved." }), null),
    ).toBeNull();
    expect(resolveVmHostFix({ available: true }, null)).toBeNull();
  });
});

describe("resolveAgentsUnavailable", () => {
  const off = (vmAvailability: VmAvailability) =>
    resolveAgentsUnavailable({ vmAvailability }, "Desk");

  it.each<[string, VmAvailability, string, string | null]>([
    [
      "the platform can't",
      { available: false, reason: "unsupported-platform" },
      "Linux server on x86-64 or ARM64",
      "Install F10 Code on a Linux computer (x86-64 or ARM64)",
    ],
    ["KVM is off", { available: false, reason: "kvm-unavailable" }, "/dev/kvm", "Turn on"],
    [
      "the VM helper is missing",
      {
        available: false,
        reason: "flatpak-sandbox",
        broker: { problem: "missing", installBranch: "stable" },
      },
      "VM helper",
      "on Desk",
    ],
    [
      "building the image needs a tool",
      { available: true, image: { status: "missing", detail: "unsquashfs" } },
      "unsquashfs",
      null,
    ],
    [
      "no isolation level is possible",
      { available: true, isolation: { reason: "landlock-unavailable" } },
      "Landlock",
      null,
    ],
    [
      "the server's user may not open /dev/kvm",
      { available: false, reason: "kvm-unavailable", kvmFix: { type: "kvm-group" } },
      "may not open /dev/kvm",
      "restart that computer",
    ],
  ])("says why and what to do when %s", (_name, availability, reason, fix) => {
    const state = off(availability);
    expect(state?.title).toBe("This server can't run agents");
    expect(state?.reason).toContain(reason);
    if (fix === null) expect(state?.fix).toBeNull();
    else expect(state?.fix).toContain(fix);
  });

  it("stays quiet when VMs start, and until the server has said", () => {
    expect(off({ available: true, image: { status: "missing" } })).toBeNull();
    expect(resolveAgentsUnavailable({}, null)).toBeNull();
  });
});

it("locks a thread that ran on the host, and none that is or becomes a VM thread", () => {
  const run = {};
  expect(resolveHostThreadLock({ latestRun: run })?.reason).toContain("Start a new thread");
  expect(resolveHostThreadLock({ isolation: "vm", latestRun: run })).toBeNull();
  expect(resolveHostThreadLock({ latestRun: null })).toBeNull();
});

it("never shows the project folder's Git or files as a VM thread's", () => {
  const id = ThreadId.make("t");
  const host = "/home/me/project";
  expect(resolveThreadFolders({ id, isolation: "vm", latestRun: null }, host, true)).toEqual({
    git: null,
    files: vmWorkspaceCwd(id),
  });
  // A new thread's VM hasn't started; its draft still picks a branch in the project folder.
  expect(resolveThreadFolders(null, host, undefined)).toEqual({ git: host, files: null });
  expect(resolveThreadFolders({ id, latestRun: null }, host, undefined).files).toBeNull();
  expect(resolveThreadFolders({ id, latestRun: {} }, host, undefined)).toEqual({
    git: host,
    files: host,
  });
});

it("shows a command for /dev/kvm built here, from the server's reason alone", () => {
  const command = (kvmFix: VmAvailability["kvmFix"]) =>
    resolveVmHostFix(
      { available: false, reason: "kvm-unavailable", ...(kvmFix && { kvmFix }) },
      null,
    )?.command;
  expect(command({ type: "kvm-group" })).toBe('sudo usermod -aG kvm "$USER"');
  expect(command({ type: "launcher-package", suite: "nightly" })).toContain(
    "sudo apt install f10code-vm-launcher",
  );
  const forged = { type: "launcher-package", suite: "x'; sh #" };
  expect(command(forged as unknown as VmAvailability["kvmFix"])).toBeUndefined();
});

describe("resolveVmWorkspaceOption", () => {
  const ready = {
    availability: { available: true } satisfies VmAvailability,
    projectIsGitRepo: true,
    providers: [{ displayName: "Claude", supportsVmIsolation: true }],
  };

  it("is unknown until the server has said", () => {
    expect(resolveVmWorkspaceOption({ ...ready, availability: undefined })).toBeNull();
  });

  it.each([
    ["the server, project and provider can run one", {}, null],
    [
      "the server has no KVM",
      { availability: { available: false, reason: "kvm-unavailable" } },
      "VM threads need KVM, and /dev/kvm is not available on this server.",
    ],
    [
      "the root filesystem image is missing",
      { availability: { available: false, reason: "rootfs-missing", detail: "/vm/rootfs.ext4" } },
      "The VM root filesystem image is missing: /vm/rootfs.ext4. vp run vm:image builds it.",
    ],
    [
      "the project folder is not a repository",
      { projectIsGitRepo: false },
      "VM threads need the project folder to be a Git repository.",
    ],
    [
      "the provider can't run in a VM",
      { providers: [{ displayName: "Codex", supportsVmIsolation: false }] },
      "Codex can't run VM threads.",
    ],
    [
      "the provider predates VM support",
      { providers: [{ displayName: "Codex" }] },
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
    [
      "the image isn't built and can't be",
      { availability: { available: true, image: { status: "missing", detail: "podman" } } },
      "The VM image isn't built yet, and building it needs podman on this server.",
    ],
    [
      "no isolation level can run",
      {
        availability: {
          available: true,
          isolation: { reason: "landlock-unavailable" },
        },
      },
      "This host's kernel has no Landlock, which every VM needs.",
    ],
    [
      "VMs run contained",
      { availability: { available: true, isolation: { level: "contained" } } },
      null,
    ],
    [
      "no provider is selected",
      { providers: [null] },
      "The selected provider can't run VM threads.",
    ],
    [
      "one of several selected models' providers can't run in a VM",
      {
        providers: [
          { displayName: "Claude", supportsVmIsolation: true },
          { displayName: "Cursor", supportsVmIsolation: false },
          { displayName: "Grok", supportsVmIsolation: false },
        ],
      },
      "Cursor can't run VM threads.",
    ],
  ] as const)("when %s, offers VM with its disabled reason", (_case, change, disabledReason) => {
    expect(resolveVmWorkspaceOption({ ...ready, ...change })?.disabledReason).toBe(disabledReason);
  });

  it("offers VM while the image isn't built, saying the first start builds it", () => {
    expect(
      resolveVmWorkspaceOption({
        ...ready,
        availability: { available: true, image: { status: "missing" } },
      }),
    ).toEqual({
      disabledReason: null,
      note: "The VM image isn't downloaded yet. Starting the first VM thread downloads it, which can take a few minutes.",
    });
  });
});

describe("vmBranchNotice", () => {
  it.each([
    ["local", false, 0, false, null],
    ["local", false, 0, true, "Uncommitted changes on main won't be in the VM."],
    ["local", false, 2, false, "2 commits on main aren't pushed, so the VM won't have them."],
    [
      "local",
      false,
      1,
      true,
      "1 commit on main isn't pushed and some changes aren't committed, so the VM won't have them.",
    ],
    ["local", true, 0, true, "main isn't on the remote. Push it first, or pick another branch."],
    ["worktree", true, 0, true, "Uncommitted changes on main won't be in the VM."],
  ] as const)(
    "%s, missing on the remote: %s, unpushed: %i, uncommitted: %s",
    (workspaceMode, missing, unpushedCommits, uncommittedChanges, notice) => {
      const state = { missing, unpushedCommits, uncommittedChanges };
      expect(vmBranchNotice({ workspaceMode, branch: "main", state })).toBe(notice);
    },
  );
});

describe("resolveVmStatus", () => {
  it.each([
    [
      { status: "stopped", failure: { stage: "exited", message: "guest panicked" } },
      "Stopped unexpectedly",
    ],
    [{ status: "absent", failure: { stage: "disk", message: "no space" } }, "Failed to start"],
    // A boot clears the failure, so a live VM never shows one.
    [{ status: "starting", failure: { stage: "connect", message: "timed out" } }, "Starting"],
    [{ status: "stopped" }, "Stopped"],
    [{ status: "stopped", hibernated: true }, "Hibernated"],
    [{ status: "absent" }, "Not created"],
    [{ status: "absent", deleted: true }, "Deleted"],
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

  it("says when a start waits for the VM image", () => {
    expect(resolveVmStatus({ status: "starting", waitingFor: "image" })).toMatchObject({
      label: "Downloading image",
      description:
        "Downloading the VM image first, which can take a few minutes. The VM starts once it's ready.",
    });
    expect(resolveVmStatus({ status: "starting", waitingFor: "setup" })).toMatchObject({
      label: "Running setup",
    });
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
      blocking: false,
    });
    expect(
      resolveVmImageStatus({
        available: true,
        image: {
          status: "failed",
          detail: "`podman` exited with code 125.",
          log: "/home/u/.f10/vm/images/abc/build.log",
        },
      }),
    ).toEqual({
      message:
        "Downloading the VM image failed: `podman` exited with code 125. /home/u/.f10/vm/images/abc/build.log has the details. Starting a VM tries again.",
      problem: true,
      blocking: false,
    });
    expect(
      resolveVmImageStatus({ available: true, image: { status: "outdated", detail: "podman" } }),
    ).toEqual({
      message: "The VM image is out of date, and updating it needs podman on this server.",
      problem: true,
      blocking: true,
    });
  });
});

describe("resolveVmIsolation", () => {
  it("shows the level, why it isn't higher, and the command that raises it", () => {
    const fixCommand =
      'sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 "$USER"';
    expect(
      resolveVmIsolation({
        level: "contained",
        reason: "subids-missing",
        fix: { type: "subids", first: 100_000 },
      }),
    ).toMatchObject({
      blocking: false,
      fixPrompt: "To isolate them, run this in a terminal on the server's host:",
      fixCommand,
    });
    expect(resolveVmIsolation({ level: "isolated" })).toMatchObject({
      reason: null,
      blocking: false,
      fixCommand: null,
    });
    expect(
      resolveVmIsolation({
        reason: "userns-unavailable",
        detail: "/dev/kvm isn't open to every user.",
        fix: { type: "launcher-package", suite: "stable" },
      }),
    ).toMatchObject({
      message: "VMs can't start on this server.",
      reason: "This host isn't set up for isolated VMs: /dev/kvm isn't open to every user.",
      fixPrompt: "To fix it, run this in a terminal on the server's host:",
      blocking: true,
    });
  });
});

describe("resolveVmIsolationLevel", () => {
  it("says how a VM is isolated, once it has a disk", () => {
    expect(resolveVmIsolationLevel({ status: "stopped", isolation: "isolated" })).toBe(
      "Isolated: runs as a user ID of its own, under Landlock.",
    );
    expect(resolveVmIsolationLevel({ status: "running", isolation: "contained" })).toBe(
      "Contained: runs as your user, sandboxed, under Landlock.",
    );
    // A stopped VM's next start picks its level.
    expect(resolveVmIsolationLevel({ status: "stopped" })).toBeNull();
  });
});
