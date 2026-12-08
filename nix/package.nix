{
  lib,
  stdenv,
  callPackage,
  cloudflared,
  symlinkJoin,
  makeBinaryWrapper,
  enableAzureDevOps ? false,
  azure-cli,
  azure-cli-extensions,
  enableBitbucket ? false,
  bitbucket-cli,
  enableClaude ? false,
  claude-code,
  enableCodex ? true,
  codex,
  enableCursor ? false,
  code-cursor,
  enableCursorCli ? false,
  cursor-cli,
  enableGitHub ? true,
  gh,
  enableGit ? true,
  git,
  enableGitLab ? false,
  glab,
  enableJujutsu ? false,
  jujutsu,
  enableOpencode ? false,
  opencode,
  enableResourceMonitor ? true,
  enableTelemetry ? false,
  # The server offers VM threads on x86_64 Linux only.
  enableVmThreads ? stdenv.hostPlatform.isLinux && stdenv.hostPlatform.isx86_64,
  openssh,
  e2fsprogs,
  squashfsTools,
  t3code-unwrapped,
  t3code-resource-monitor ? callPackage ./resource-monitor.nix { inherit t3code-unwrapped; },
}:

let
  runtimePackages =
    lib.optionals enableAzureDevOps [
      (azure-cli.withExtensions [ azure-cli-extensions.azure-devops ])
    ]
    ++ lib.optionals enableBitbucket [ bitbucket-cli ]
    ++ lib.optionals enableClaude [ claude-code ]
    ++ lib.optionals enableCodex [ codex ]
    ++ lib.optionals enableCursor [ code-cursor ]
    ++ lib.optionals enableCursorCli [ cursor-cli ]
    ++ lib.optionals enableGitHub [ gh ]
    ++ lib.optionals enableGit [ git ]
    ++ lib.optionals enableGitLab [ glab ]
    ++ lib.optionals enableJujutsu [ jujutsu ]
    ++ lib.optionals enableOpencode [ opencode ];

  # The resource monitor sidecar is a separate Rust binary that upstream only
  # builds in its electron-builder pipeline, not in `build:desktop`. The server
  # checks this variable before any bundled location, and the desktop app's
  # server child inherits it.
  wrapperArgs =
    lib.optionals (runtimePackages != [ ]) [
      "--prefix"
      "PATH"
      ":"
      (lib.makeBinPath runtimePackages)
    ]
    # VM threads look up ssh, ssh-keygen, mkfs.ext4, git and mksquashfs on PATH.
    # Appended, so the host's own OpenSSH, which Git also uses, keeps precedence.
    ++ lib.optionals enableVmThreads [
      "--suffix"
      "PATH"
      ":"
      (lib.makeBinPath [
        openssh
        e2fsprogs
        git
        squashfsTools
      ])
    ]
    # Use nixpkgs cloudflared for T3 Connect instead of downloading a copy at runtime.
    ++ [
      "--set-default"
      "T3CODE_CLOUDFLARED_PATH"
      (lib.getExe cloudflared)
    ]
    # Upstream has no setting to turn telemetry off, so opt out by default.
    # https://github.com/pingdotgg/t3code/issues/1397
    ++ [
      "--set-default"
      "T3CODE_TELEMETRY_ENABLED"
      (lib.boolToString enableTelemetry)
    ]
    ++ lib.optionals enableResourceMonitor [
      "--set-default"
      "T3CODE_RESOURCE_MONITOR_PATH"
      (lib.getExe t3code-resource-monitor)
    ];

in
symlinkJoin {
  pname = "f10code";
  inherit (t3code-unwrapped) version;
  __structuredAttrs = true;
  strictDeps = true;

  paths = [ t3code-unwrapped ];

  nativeBuildInputs = [ makeBinaryWrapper ];

  postBuild = ''
    for program in "$out/bin"/*; do
      if [[ "$(basename "$program")" == f10code-desktop ]]; then
        wrapProgram "$program" ${lib.escapeShellArgs wrapperArgs} \
          --set-default T3CODE_DESKTOP_LAUNCHER_PATH "$out/bin/f10code-desktop"
      else
        wrapProgram "$program" ${lib.escapeShellArgs wrapperArgs}
      fi
    done
  '';

  passthru = {
    unwrapped = t3code-unwrapped;
    resourceMonitor = t3code-resource-monitor;
  }
  // t3code-unwrapped.passthru;

  meta = {
    # Manually inherit so that pos works
    inherit (t3code-unwrapped.meta)
      description
      homepage
      downloadPage
      changelog
      license
      maintainers
      mainProgram
      platforms
      ;
  };
}
