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

      # Static musl, as upstream's release binaries are; the musl target picks Firecracker's seccomp
      # filters for musl. Built like upstream's tools/release.sh:
      # - nixpkgs' target rustflags replace the repository's [build] rustflags, so these restore
      #   its -Ccodegen-units=1 (without nixpkgs' forced frame pointers) and add a build ID;
      # - aws-lc-sys builds its bundled aws-lc with the repository's [env] (no jitter entropy, no
      #   AVX-512), not nixpkgs' system aws-lc, which upstream never tested.
      # Never give the release profile debug info: build.rs then embeds an allow-all filter.
      # firecracker/Cargo.lock is v1.18.0's with serde_json 1.0.157 (RUSTSEC-2026-0649, -0650,
      # -0659) and serde 1.0.230 (1.0.229 is yanked), as upstream's main has them. Drop it once a
      # Firecracker release has these versions.
      firecrackerBuild = pkgs.pkgsStatic.firecracker.overrideAttrs (old: {
        version = firecrackerVersion;
        src = firecrackerSource;
        postPatch = (old.postPatch or "") + ''
          cp ${./firecracker/Cargo.lock} Cargo.lock
        '';
        cargoDeps = pkgs.pkgsStatic.rustPlatform.importCargoLock {
          lockFile = ./firecracker/Cargo.lock;
          outputHashes."micro_http-0.1.0" = "sha256-UTj6L1WjgWgopiAic/30KfTS/U84tuXZpJjiChCR+/k=";
        };
        doCheck = false;
        dontCargoUseSystemLibs = true;
        # pkgsStatic propagates buildInputs, and aws-lc-sys links a system aws-lc it can find.
        buildInputs = [ ];
        propagatedBuildInputs = [ ];
        env = (old.env or { }) // {
          AWS_LC_SYS_USE_SYSTEM = "0";
          CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS = lib.concatStringsSep " " [
            "-Ctarget-feature=+crt-static"
            "-Ccodegen-units=1"
            "-Clink-arg=-Wl,--build-id=sha1"
          ];
        };
      });

      # The guest kernel: kernel.org's source with the config Firecracker's CI builds its 6.18
      # guest kernel from (resources/rebuild.sh), which has virtio-vsock, ext4, devtmpfs and the
      # KVM PTP clock built in.
      kernelVersion = "6.18.67";
      guestConfigs = "${firecrackerSource}/resources/guest_configs";
      vmlinux = pkgs.stdenv.mkDerivation {
        pname = "vmlinux";
        version = kernelVersion;
        src = pkgs.fetchurl {
          url = "mirror://kernel/linux/kernel/v6.x/linux-${kernelVersion}.tar.xz";
          hash = "sha256-UQGuy5GYyBU/aRW19RhjM7jl8Bt/Ga5GXznBTcOgpUw=";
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

      # Fails unless Firecracker embeds the seccomp filters compiled from the musl target's JSON,
      # so a build that fell back to resources/seccomp/unimplemented.json (allow-all) never ships.
      firecracker =
        pkgs.runCommand "firecracker" { nativeBuildInputs = [ pkgs.python3 ]; } ''
          ${firecrackerBuild}/bin/seccompiler-bin --target-arch x86_64 \
            --input-file ${firecrackerSource}/resources/seccomp/x86_64-unknown-linux-musl.json \
            --output-file filters.bpf
          python3 -c 'import sys; f = open(sys.argv[1], "rb").read(); b = open(sys.argv[2], "rb").read(); sys.exit(0 if len(f) > 1000 and f in b else "Firecracker does not embed its musl seccomp filters")' \
            filters.bpf ${firecrackerBuild}/bin/firecracker
          install -m 0755 ${firecrackerBuild}/bin/firecracker $out
        '';

      # Static, so a host without bubblewrap (Fedora Server has no Flatpak) can still run it.
      bwrap = pkgs.runCommand "bwrap" { } ''
        install -m 0755 ${pkgs.pkgsStatic.bubblewrap}/bin/bwrap $out
      '';

      # Starts a VM rootless (see the header of f10-vm-launch/src/main.rs). Built like Firecracker,
      # static musl with one codegen unit and a build ID; it execs only the bwrap and Firecracker
      # above, whose sha256s it takes from those outputs as it builds.
      f10-vm-launch-build = pkgs.pkgsStatic.rustPlatform.buildRustPackage {
        pname = "f10-vm-launch";
        version = (lib.importTOML ./f10-vm-launch/Cargo.toml).package.version;
        src = lib.fileset.toSource {
          root = ./f10-vm-launch;
          fileset = lib.fileset.unions [
            ./f10-vm-launch/Cargo.toml
            ./f10-vm-launch/Cargo.lock
            ./f10-vm-launch/src
          ];
        };
        cargoLock.lockFile = ./f10-vm-launch/Cargo.lock;
        env.CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_RUSTFLAGS = lib.concatStringsSep " " [
          "-Ctarget-feature=+crt-static"
          "-Ccodegen-units=1"
          "-Clink-arg=-Wl,--build-id=sha1"
        ];
        # Exported in the shell every phase runs in, so the tests see them too.
        preBuild = ''
          export F10_FIRECRACKER_SHA256=$(sha256sum ${firecracker} | cut -d' ' -f1)
          export F10_BWRAP_SHA256=$(sha256sum ${bwrap} | cut -d' ' -f1)
        '';
      };
      f10-vm-launch = pkgs.runCommand "f10-vm-launch" { } ''
        install -m 0755 ${f10-vm-launch-build}/bin/f10-vm-launch $out
      '';

      # nixpkgs' Go without its patches that point the standard library at /nix/store data files
      # (protocols, services, mime.types, zoneinfo), so the binaries read the host's like upstream Go
      # and hold no store path a nixpkgs bump would change.
      goUnpatched = pkgs.go.overrideAttrs (old: {
        patches = lib.filter (
          patch:
          !lib.any (name: lib.hasInfix name (toString patch)) [
            "iana-etc"
            "mailcap"
            "tzdata"
          ]
        ) old.patches;
      });

      # Answers WebRTC offers for the server over a pipe (the header of f10-rtc-peer/main.go). Static,
      # CGO-free Go, with nixpkgs' -trimpath and empty build ID. arm64 is native Go told GOARCH:
      # pkgsCross gives even a CGO-free binary a /nix/store interpreter.
      rtcPeerModule =
        {
          pname,
          subPackage,
          goarch ? "amd64",
          doCheck ? false,
        }:
        let
          build = (pkgs.buildGoModule.override { go = goUnpatched; }) {
            inherit pname doCheck;
            version = "1";
            src = lib.fileset.toSource {
              root = ./f10-rtc-peer;
              fileset = lib.fileset.unions [
                ./f10-rtc-peer/go.mod
                ./f10-rtc-peer/go.sum
                (lib.fileset.fileFilter (file: file.hasExt "go") ./f10-rtc-peer)
              ];
            };
            vendorHash = "sha256-TWh6YIkoGMnLSI0yD6FIkDPXycSw4rzrsqRe8wXNMjE=";
            subPackages = [ subPackage ];
            env.CGO_ENABLED = "0";
            # No -s: govulncheck needs the symbol table to tell called code from linked modules, and
            # without it reports every advisory of every module.
            ldflags = [ "-w" ];
            # The tests build the test peer themselves and connect over loopback, which the sandbox has.
            preCheck = ''
              unformatted=$(gofmt -l ./*.go testpeer)
              [ -z "$unformatted" ] || { echo "gofmt: $unformatted" >&2; exit 1; }
              go vet ./...
            '';
          };
        in
        # After buildGoModule, which sets GOARCH to the host's.
        build.overrideAttrs (old: {
          env = old.env // {
            GOARCH = goarch;
          };
        });
      rtcPeerFile =
        name: build: path:
        pkgs.runCommand name { } ''
          install -m 0755 ${build}/bin/${path} $out
        '';
      f10-rtc-peer = rtcPeerFile "f10-rtc-peer" (rtcPeerModule {
        pname = "f10-rtc-peer";
        subPackage = ".";
      }) "f10-rtc-peer";
      f10-rtc-peer-arm64 = rtcPeerFile "f10-rtc-peer-arm64" (rtcPeerModule {
        pname = "f10-rtc-peer";
        subPackage = ".";
        goarch = "arm64";
      }) "linux_arm64/f10-rtc-peer";
      # Plays the browser in tests and benchmarks; never shipped.
      f10-rtc-peer-testpeer = rtcPeerFile "f10-rtc-peer-testpeer" (rtcPeerModule {
        pname = "f10-rtc-peer-testpeer";
        subPackage = "testpeer";
      }) "testpeer";

      # Fails when either sidecar build links a Go module that no "rtc-peer" notice in
      # third-party-licenses.config.json lists under goModules, or a notice lists one it doesn't
      # link; when a notice's generated preamble names other modules than its goModules; or when
      # the Go notice lacks a golang.org/x module's PATENTS grant, verbatim from the vendored source.
      rtcPeerNotices =
        let
          notices = lib.filter (
            notice: lib.elem "rtc-peer" (notice.bundles or [ ])
          ) (lib.importJSON ../third-party-licenses.config.json).customNotices;
          noticed = lib.concatMap (notice: notice.goModules or [ ]) notices;
          # Module paths are the preamble's words with a slash, less a sentence's final period.
          preambleModules =
            notice:
            lib.pipe (notice.generatedNotices or [ ]) [
              (lib.concatMap (generated: generated.preamble or [ ]))
              (lib.concatMap (text: lib.filter lib.isString (builtins.split "[ ,]+" text)))
              (map (word: lib.removeSuffix "." word))
              (lib.filter (lib.hasInfix "/"))
            ];
          preambleDrift = lib.filter (
            notice:
            preambleModules notice != [ ]
            && lib.sort lib.lessThan (preambleModules notice) != lib.sort lib.lessThan (notice.goModules or [ ])
          ) notices;
          goNotice = ../third-party-licenses/rtc-peer/go.txt;
          vendored =
            (rtcPeerModule {
              pname = "f10-rtc-peer";
              subPackage = ".";
            }).goModules;
          xModules = lib.filter (lib.hasPrefix "golang.org/x/") noticed;
        in
        assert lib.assertMsg (preambleDrift == [ ])
          "The preamble of these rtc-peer notices names other modules than their goModules: ${
            lib.concatMapStringsSep ", " (notice: notice.name) preambleDrift
          }";
        pkgs.runCommand "f10-rtc-peer-notices" { nativeBuildInputs = [ goUnpatched ]; } ''
          printf '%s\n' ${lib.escapeShellArgs noticed} | LC_ALL=C sort > noticed
          for binary in ${f10-rtc-peer} ${f10-rtc-peer-arm64}; do
            go version -m "$binary" | awk '$1 == "dep" { print $2 }' | LC_ALL=C sort > linked
            diff -u noticed linked || {
              echo "Update the rtc-peer notices in third-party-licenses.config.json (- noticed, + linked) for $binary." >&2
              exit 1
            }
          done
          for module in ${lib.escapeShellArgs xModules}; do
            patents=${vendored}/$module/PATENTS
            tail -c "$(wc -c < "$patents")" ${goNotice} | cmp -s - "$patents" || {
              echo "third-party-licenses/rtc-peer/go.txt must end with $module's PATENTS file." >&2
              exit 1
            }
          done
          touch $out
        '';

      # RustSec advisories that don't apply to the binaries, each with the reason.
      auditIgnores = { };
      # Go advisories (GO-YYYY-NNNN) that govulncheck finds called but don't apply, each with the
      # reason. govulncheck has no ignore flag, so the audit filters its JSON findings.
      govulncheckIgnores = { };

      # Checks the binaries given against the advisory DBs: Rust ones against RustSec, from the
      # dependency list cargo-auditable embeds, and Go ones with govulncheck, from their build info
      # and symbols. A sandboxed check could not fetch the DBs, so this is an app.
      audit = pkgs.writeShellApplication {
        name = "audit";
        runtimeInputs = [
          pkgs.cargo-audit
          pkgs.govulncheck
          pkgs.binutils-unwrapped
          pkgs.jq
        ];
        text = ''
          rust=()
          findings=$(mktemp)
          trap 'rm -f "$findings"' EXIT
          for file in "$@"; do
            sections=$(readelf -S "$file")
            if grep -q '\.go\.buildinfo' <<<"$sections"; then
              govulncheck -mode=binary -format json "$file" >"$findings"
              # Fails closed: a stream without govulncheck's config message, or a finding without an
              # advisory and a trace, means the format changed, and filtering it would pass silently.
              jq -e -s '
                any(.[]; (.config.protocol_version | type) == "string")
                and all(.[] | select(has("finding")) | .finding;
                  (.osv | type) == "string" and (.trace | type) == "array" and (.trace | length) > 0)
              ' "$findings" >/dev/null || {
                echo "govulncheck's JSON for $file is not in the format this audit reads" >&2
                exit 1
              }
              # As the text report counts them: findings that reach a function the binary calls.
              called=$(
                jq -r --argjson ignored ${lib.escapeShellArg (builtins.toJSON (lib.attrNames govulncheckIgnores))} '
                  select(has("finding")) | .finding
                  | select(.trace[0].function != null and (.osv as $id | $ignored | index($id) | not))
                  | .osv
                ' "$findings" | sort -u
              ) || {
                echo "Reading govulncheck's findings for $file failed" >&2
                exit 1
              }
              if [ -n "$called" ]; then
                govulncheck -mode=binary -show traces "$file" || true
                echo "$file calls code with these Go advisories: $called" >&2
                exit 1
              fi
              echo "$file: no called Go advisories"
            elif grep -q '\.dep-v0' <<<"$sections"; then
              rust+=("$file")
            else
              echo "$file has no cargo-auditable dependency list or Go build info" >&2
              exit 1
            fi
          done
          if [ ''${#rust[@]} -gt 0 ]; then
            cargo-audit audit ${
              lib.concatMapStringsSep " " (id: "--ignore ${id}") (lib.attrNames auditIgnores)
            } bin "''${rust[@]}"
          fi
        '';
      };
    in
    {
      packages.x86_64-linux = {
        inherit vmlinux;
        inherit firecracker;
        inherit f10-vm-launch;
        inherit bwrap;
        inherit f10-rtc-peer f10-rtc-peer-arm64 f10-rtc-peer-testpeer;
      };

      checks.x86_64-linux.f10-rtc-peer-notices = rtcPeerNotices;

      checks.x86_64-linux.f10-rtc-peer = rtcPeerModule {
        pname = "f10-rtc-peer-check";
        subPackage = ".";
        doCheck = true;
      };

      apps.x86_64-linux.audit = {
        type = "app";
        program = lib.getExe audit;
      };
    };
}
