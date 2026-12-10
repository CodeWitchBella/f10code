{
  # Third-party binaries F10 Code ships, rebuilt from source so anyone can check them bit for bit.
  # Pins with `nix` in packages/vm-firecracker/src/guestImage.ts name these outputs; each is a
  # single file, the one scripts/f10-mirror.ts uploads. Runbook: docs/operations/06_f10-release.md.
  description = "F10 Code's reproducible third-party binaries";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";

  outputs =
    { nixpkgs, ... }:
    let
      pkgs = nixpkgs.legacyPackages.x86_64-linux;
      inherit (pkgs) lib;

      firecrackerVersion = "1.18.0";
      firecrackerSource = pkgs.fetchFromGitHub {
        owner = "firecracker-microvm";
        repo = "firecracker";
        tag = "v${firecrackerVersion}";
        hash = "sha256-JA9NjEYOVegrRJqOtyMqB/hrkhRggg3CpcDyXLYlfq0=";
      };

      # Static musl, as upstream's release binaries are; the jailer needs it, and the musl target
      # picks Firecracker's seccomp filters for musl.
      firecrackerBuild = pkgs.pkgsStatic.firecracker.overrideAttrs {
        version = firecrackerVersion;
        src = firecrackerSource;
        doCheck = false;
      };

      # The guest kernel: kernel.org's source with the config Firecracker's CI builds its 6.18
      # guest kernel from (resources/rebuild.sh), which has virtio-vsock, ext4, devtmpfs and the
      # KVM PTP clock built in.
      kernelVersion = "6.18.62";
      guestConfigs = "${firecrackerSource}/resources/guest_configs";
      vmlinux = pkgs.stdenv.mkDerivation {
        pname = "vmlinux";
        version = kernelVersion;
        src = pkgs.fetchurl {
          url = "mirror://kernel/linux/kernel/v6.x/linux-${kernelVersion}.tar.xz";
          hash = "sha256-SQp67fGzVcVl06bAUzPMzLXaggZOyka1kESKcJnX1lE=";
        };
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
          awk 1 ${guestConfigs}/microvm-kernel-ci-x86_64-6.18.config \
            ${guestConfigs}/ci.config ${guestConfigs}/nvme.config ${guestConfigs}/efi.config >.config
          make $makeFlags olddefconfig
          runHook postConfigure
        '';
        buildFlags = [ "vmlinux" ];
        installPhase = ''
          install -m 0644 vmlinux $out
        '';
        dontFixup = true;
      };

      binary =
        name:
        pkgs.runCommand name { } ''
          install -m 0755 ${firecrackerBuild}/bin/${name} $out
        '';
    in
    {
      packages.x86_64-linux = {
        inherit vmlinux;
        firecracker = binary "firecracker";
        jailer = binary "jailer";
      };
    };
}
