{
  description = "F10 Code: T3 Code with VM threads (CodeWitchBella/t3code fork)";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    # The pnpm toolchain behind the pnpmDeps hash: another pnpm, fetcher, zstd
    # or sqlite changes the hash, so consumers must not `follows` this input.
    nixpkgs-pnpm.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    {
      self,
      nixpkgs,
      nixpkgs-pnpm,
    }:
    let
      inherit (nixpkgs) lib;

      # Packaging stays out of the app's source, so editing it doesn't rebuild
      # the app. `.repos` holds vendored reference code the build never reads.
      appFiles = lib.fileset.difference ./. (
        lib.fileset.unions [
          ./flake.nix
          ./flake.lock
          ./nix
          ./.repos
        ]
      );
      src = lib.fileset.toSource {
        root = ./.;
        fileset = appFiles;
      };
      # Everything `pnpm install` reads: manifests, lockfile, patches and the
      # vendored tarballs that package.json files point at.
      depsSrc = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.intersection appFiles (
          lib.fileset.unions [
            (lib.fileset.fileFilter (file: file.name == "package.json") ./.)
            ./pnpm-lock.yaml
            ./pnpm-workspace.yaml
            ./.pnpmfile.cjs
            ./patches
            ./apps/mobile/deps
            ./apps/web/deps
          ]
        );
      };

      forAllSystems = lib.genAttrs [
        "x86_64-linux"
        "aarch64-linux"
      ];
    in
    {
      packages = forAllSystems (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        rec {
          f10code = pkgs.callPackage ./nix/package.nix {
            t3code-unwrapped = pkgs.callPackage ./nix/unwrapped.nix {
              inherit src depsSrc;
              shortRev = self.shortRev or self.dirtyShortRev;
              vmGuestAgent =
                if system == "x86_64-linux" then
                  pkgs.pkgsStatic.callPackage ./nix/vm-agent.nix { inherit src; }
                else
                  null;
              inherit (nixpkgs-pnpm.legacyPackages.${system})
                pnpm_12
                fetchPnpmDeps
                pnpmConfigHook
                pnpmBuildHook
                ;
            };
          };
          default = f10code;
        }
      );
    };
}
