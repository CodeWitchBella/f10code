{
  lib,
  ps,
  rustPlatform,
  stdenv,
  t3code-unwrapped,
}:

rustPlatform.buildRustPackage {
  pname = "t3code-resource-monitor";
  inherit (t3code-unwrapped) version src;

  sourceRoot = "source/native/resource-monitor";

  cargoLock.lockFile = "${t3code-unwrapped.src}/native/resource-monitor/Cargo.lock";

  nativeCheckInputs = lib.optionals stdenv.hostPlatform.isDarwin [ ps ];

  postPatch = ''
    # Convert BSD date syntax to GNU date syntax.
    substituteInPlace src/main.rs \
      --replace-fail '"-r",' '"-d",' \
      --replace-fail '&(row.start_time_micros / 1_000_000).to_string(),' \
                     '&format!("@{}", row.start_time_micros / 1_000_000),'
  '';

  meta = {
    description = "Native resource diagnostics sidecar for T3 Code";
    inherit (t3code-unwrapped.meta)
      homepage
      changelog
      license
      maintainers
      platforms
      ;
    mainProgram = "t3-resource-monitor";
  };
}
