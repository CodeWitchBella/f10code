import type { VmHostFiles } from "./hostFiles.ts";

const file = (digit: string, size: number) => ({ sha256: digit.repeat(64), size });

/** Host files no server publishes, for tests that never download them. */
export const TEST_VM_HOST_FILES: VmHostFiles = {
  firecracker: file("1", 5),
  "f10-vm-launch": file("2", 4),
  bwrap: file("3", 3),
  vmlinux: file("4", 6),
};
