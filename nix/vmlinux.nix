# The VMs' guest kernel, from sources given to it: nix/flake.nix fetches them, and the source bundle
# published beside the kernel (nix/vm-source) has them as files. So whoever has the bundle builds
# the kernel with the recipe the published one was built with.
{
  pkgs,
  version,
  src,
  patches,
  # Firecracker's resources/guest_configs.
  guestConfigs,
}:
let
  arch = pkgs.stdenv.hostPlatform.parsed.cpu.name;
  # Firecracker boots an ELF on x86_64 and an arm64 Image on aarch64; both ship as `vmlinux`.
  kernelTarget = if arch == "aarch64" then "Image" else "vmlinux";
  kernelFile = if arch == "aarch64" then "arch/arm64/boot/Image" else "vmlinux";
in
pkgs.stdenv.mkDerivation {
  pname = "vmlinux";
  inherit version src patches;
  nativeBuildInputs = with pkgs; [
    bc
    bison
    flex
    perl
    python3
  ];
  buildInputs = with pkgs; [
    elfutils
    openssl
  ];
  enableParallelBuilding = true;
  # The compiler wrapper's hardening flags are not the kernel's to take.
  hardeningDisable = [ "all" ];
  # Else the vDSOs carry this build's store path, and the source bundle's build, which has another,
  # gives other bytes.
  NIX_NO_SELF_RPATH = "1";
  makeFlags = [
    "KBUILD_BUILD_USER=f10code"
    "KBUILD_BUILD_HOST=nix"
    "KBUILD_BUILD_VERSION=1"
  ];
  postPatch = "patchShebangs scripts tools";
  configurePhase = ''
    runHook preConfigure
    export KBUILD_BUILD_TIMESTAMP="$(date -u -d @$SOURCE_DATE_EPOCH)"
    # Later files override earlier ones, as in Firecracker's CI.
    awk 1 ${guestConfigs}/microvm-kernel-ci-${arch}-6.18.config \
      ${guestConfigs}/ci.config ${guestConfigs}/nvme.config ${guestConfigs}/efi.config >.config
    make $makeFlags olddefconfig
    runHook postConfigure
  '';
  buildFlags = [ kernelTarget ];
  installPhase = ''
    install -m 0644 ${kernelFile} $out
  '';
  dontFixup = true;
}
