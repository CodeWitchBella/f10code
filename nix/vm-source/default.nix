# Builds the guest kernel and bwrap from the files in this folder: see README.md.
{
  linux-source ? ./linux-source,
}:
let
  versions = builtins.fromJSON (builtins.readFile ./versions.json);
  # The compiler and tools both were built with.
  pkgs = import (builtins.fetchTarball {
    url = "https://github.com/NixOS/nixpkgs/archive/${versions.nixpkgs.rev}.tar.gz";
    inherit (versions.nixpkgs) sha256;
  }) { };
  inherit (pkgs) lib;
  patches = ./kernel/patches;
in
{
  vmlinux = import ./vmlinux.nix {
    inherit pkgs;
    version = versions.kernel;
    # Named as kernel.org does: Nix unpacks by the file's extension.
    src = builtins.path {
      path = linux-source;
      name = "linux-${versions.kernel}.tar.xz";
    };
    patches = map (name: patches + "/${name}") (lib.naturalSort (lib.attrNames (builtins.readDir patches)));
    guestConfigs = ./kernel/guest_configs;
  };
  # nixpkgs' recipe with this folder's bubblewrap.
  bwrap = pkgs.pkgsStatic.bubblewrap.overrideAttrs (old: {
    src = builtins.path {
      path = ./bwrap + "/bubblewrap-${old.version}";
      name = "source";
    };
  });
}
