{
  lib,
  rustPlatform,
  src,
}:

let
  # Only the crate's own files, so app commits don't rebuild it.
  crateSrc = builtins.path {
    name = "source";
    path = "${src}/native/vm-agent";
  };
in
# Built from pkgsStatic: the binary runs in the Debian guest, outside the Nix store.
rustPlatform.buildRustPackage {
  pname = "t3-vm-agent";
  inherit ((lib.importTOML "${crateSrc}/Cargo.toml").package) version;
  src = crateSrc;

  cargoLock.lockFile = "${crateSrc}/Cargo.lock";

  meta = {
    description = "T3 Code's agent inside VM threads' guests";
    license = lib.licenses.mit;
    platforms = [ "x86_64-linux" ];
    mainProgram = "t3-vm-agent";
  };
}
