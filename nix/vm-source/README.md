# Source of F10 Code's guest kernel and bwrap

- `kernel/`: our patches to kernel.org's Linux @kernelVersion@ and the configuration files, which come from
  Firecracker. Linux itself is the file `linux-source`, served beside this archive.
- `bwrap/`: the source of bubblewrap and of the libraries linked into our static `bwrap`.
- `vmlinux.nix`, `default.nix`: the build recipes. `versions.json` names the nixpkgs revision that has the
  compiler, the libraries and the recipe of bwrap.

## The same bytes, with Nix

Put `linux-source` in this folder. On x86-64 for the x86-64 files, on ARM64 for the ARM64 ones:

    nix-build -A vmlinux
    nix-build -A bwrap

`result` is the kernel, and `result/bin/bwrap` bwrap. `sha256sum` gives the hash of the published file.

## Without Nix

    tar -xf linux-source && cd linux-@kernelVersion@
    for patch in ../kernel/patches/*; do patch -p1 < "$patch"; done
    awk 1 ../kernel/guest_configs/microvm-kernel-ci-$(uname -m)-6.18.config \
      ../kernel/guest_configs/{ci,nvme,efi}.config > .config
    make olddefconfig
    make vmlinux   # ARM64: make Image

The result works the same, but its bytes depend on your compiler. bwrap builds with Meson, as its own
README says.
