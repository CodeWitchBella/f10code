{
  # Third-party binaries F10 Code ships, rebuilt from source so anyone can check them bit for bit.
  # Pins with `nix` in packages/vm-firecracker/src/guestImage.ts name these outputs; each is a
  # single file, the one scripts/f10-mirror.ts uploads. Runbook: docs/operations/06_f10-release.md.
  description = "F10 Code's reproducible third-party binaries";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-26.11";
  # Rust's standard library for the Android targets, which nixpkgs' rustc lacks.
  inputs.rust-overlay = {
    url = "github:oxalica/rust-overlay/7fa794cf6ea35b7d64455be9972fdd967d5748d5";
    inputs.nixpkgs.follows = "nixpkgs";
  };
  # RustSec advisories for the sandboxed audit of f10-rtc-native's Cargo.lock; `nix flake update
  # advisory-db` bumps it. The `audit` app checks against the live database.
  inputs.advisory-db = {
    url = "github:rustsec/advisory-db";
    flake = false;
  };

  outputs =
    {
      nixpkgs,
      rust-overlay,
      advisory-db,
      ...
    }:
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

      # The mobile app's native RTC library (nix/f10-rtc-native: str0m data channels, signaling
      # crypto, the loopback bridge), a static library per Android ABI that the app's Nitro module
      # links. Built with the official Rust std for Android (same version as nixpkgs' rustc) and
      # the NDK react-native pins; aws-lc-sys builds its bundled C with the NDK clang through its
      # cc builder and pregenerated bindings (no CMake, bindgen or NASM).
      rtcNativeVersion = (lib.importTOML ./f10-rtc-native/native/Cargo.toml).package.version;
      rtcNativeSrc = lib.fileset.toSource {
        root = ./f10-rtc-native;
        fileset = lib.fileset.difference (lib.fileset.unions [
          ./f10-rtc-native/Cargo.toml
          ./f10-rtc-native/Cargo.lock
          ./f10-rtc-native/deny.toml
          ./f10-rtc-native/crypto
          ./f10-rtc-native/core
          ./f10-rtc-native/native
          ./f10-rtc-native/gateway
        ]) (lib.fileset.maybeMissing ./f10-rtc-native/native/target);
      };
      rtcNativeLock = ./f10-rtc-native/Cargo.lock;
      rtcNativeVendor = pkgs.rustPlatform.importCargoLock { lockFile = rtcNativeLock; };
      awsLcEnv = {
        AWS_LC_SYS_USE_SYSTEM = "0";
        AWS_LC_SYS_CMAKE_BUILDER = "0";
        AWS_LC_SYS_EXTERNAL_BINDGEN = "0";
      };
      rustBin = (pkgs.extend rust-overlay.overlays.default).rust-bin.stable.${pkgs.rustc.version}.minimal;
      rustAndroid = rustBin.override {
        targets = [
          "aarch64-linux-android"
          "x86_64-linux-android"
        ];
      };
      # Unfree NDK, its licence accepted only in this package set.
      androidPkgs = import nixpkgs {
        system = "x86_64-linux";
        config = {
          android_sdk.accept_license = true;
          allowUnfree = true;
        };
      };
      # = react-native's rootProject.ext.ndkVersion, so the app links with the same toolchain.
      ndkVersion = "27.1.12297006";
      ndk = "${
        (androidPkgs.androidenv.composeAndroidPackages {
          includeNDK = true;
          ndkVersions = [ ndkVersion ];
          platformVersions = [ ];
          buildToolsVersions = [ ];
          includeEmulator = false;
          includeSystemImages = false;
          includeSources = false;
        }).androidsdk
      }/libexec/android-sdk/ndk/${ndkVersion}";
      ndkBin = "${ndk}/toolchains/llvm/prebuilt/linux-x86_64/bin";
      # apps/mobile's minSdkVersion.
      androidApi = "24";
      androidAbis = {
        "arm64-v8a" = "aarch64-linux-android";
        "x86_64" = "x86_64-linux-android";
      };
      # Crates that ship no licence file: the str0m repository's crates, under its licence.
      rtcNativeNoticeFallback = {
        "is" = "str0m";
        "str0m-proto" = "str0m";
        "str0m-aws-lc-rs" = "str0m";
      };
      # Writes to `out` the notices of every crate `crate` links for `triples` (proc-macros and
      # build scripts excluded), from the licence files of their vendored sources. Needs cargo and
      # the vendored sources set up (cargoSetupHook).
      rustNotices =
        {
          crate,
          triples,
          intro,
          out,
        }:
        ''
          vendor=${rtcNativeVendor}
          printf '%s\n' ${lib.escapeShellArgs intro} > ${out}
          missing=""
          for triple in ${lib.concatStringsSep " " triples}; do
            cargo tree -p ${crate} -e normal,no-proc-macro --target $triple --offline \
              --prefix none --format '{p}'
          done | sed 's/ (\*)$//' | grep -v ' (/' | LC_ALL=C sort -u > "$TMPDIR/linked.txt"
          while read -r name version; do
            version=''${version#v}
            dir="$vendor/$name-$version"
            source=$name
            case "$name" in
              ${lib.concatStrings (
                lib.mapAttrsToList (crate: from: ''
                  ${crate}) source=${from}; dir=$(ls -d "$vendor"/${from}-[0-9]*) ;;
                '') rtcNativeNoticeFallback
              )}
            esac
            # The trailing slash follows the vendor directory's symlink to the crate; REUSE-style
            # crates keep theirs in LICENSES/.
            files=$( {
              find "$dir/" -maxdepth 1 -type f -iregex '.*/\(licen[cs]e\|copying\|notice\|unlicense\)[^/]*'
              find "$dir/" -mindepth 2 -maxdepth 2 -type f -path '*/LICENSES/*'
            } | LC_ALL=C sort)
            if [ -z "$files" ]; then
              missing="$missing $name"
              continue
            fi
            printf '\n==== %s %s%s ====\n' "$name" "$version" "$([ "$source" = "$name" ] || echo " (licence of $source)")" >> ${out}
            for file in $files; do
              printf '\n--- %s ---\n\n' "$(basename "$file")" >> ${out}
              cat "$file" >> ${out}
            done
          done < "$TMPDIR/linked.txt"
          if [ -n "$missing" ]; then
            echo "No licence file for:$missing (add it to rtcNativeNoticeFallback in nix/flake.nix with its source)" >&2
            exit 1
          fi
        '';
      # DTLS 1.3 only with fingerprint verification, and every str0m Rtc built by
      # core/src/config.rs (whose `build()` refuses anything else), over the shipped sources in
      # `dirs`; tests build a 1.2 peer on purpose. Grep, not clippy, so cfg'd-out code counts too.
      # The second grep catches any `Rtc::`/`RtcConfig::` call (UFCS `RtcConfig::build(` included)
      # and any DTLS version or crypto provider setter, not every `.build(` (ureq's builders).
      rtcGrepGuard = dirs: ''
        if grep -rnE 'DtlsVersion::(Dtls12|Auto)|set_fingerprint_verification' \
            --include='*.rs' ${lib.concatStringsSep " " dirs}; then
          echo "str0m must stay DTLS 1.3 only with fingerprint verification" >&2
          exit 1
        fi
        if grep -rnE '\b(Rtc|RtcConfig)::[a-z_]+\(|\bset_(dtls_version|crypto_provider)\(' \
            --include='*.rs' ${lib.concatStringsSep " " dirs} | grep -v '^core/src/config\.rs:'; then
          echo "Build every str0m Rtc with f10_rtc_core::{f10_rtc_config, build}" >&2
          exit 1
        fi
      '';

      rtcShippedSources = [
        "core/src"
        "native/src"
        "crypto/src"
        "gateway/src"
      ];

      # Host build and every test (the gateway's have their own check): crypto vectors, str0m interop (a gateway-shaped answerer: DTLS
      # 1.3, tamper and 1.2-only refused), STUN, bridge (incl. curl), panic and leak tests; plus
      # rustfmt, clippy, the DTLS grep above, the committed header being cbindgen's output, and
      # cargo-deny.
      f10-rtc-native-host = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-rtc-native";
        version = rtcNativeVersion;
        src = rtcNativeSrc;
        cargoLock.lockFile = rtcNativeLock;
        cargoBuildFlags = [
          "-p"
          "f10-rtc-native"
        ];
        cargoTestFlags = [
          "--workspace"
          "--exclude"
          "f10-gateway"
        ];
        # The release profile's fat LTO would make every test binary slow to link.
        checkType = "debug";
        nativeBuildInputs = [
          pkgs.clippy
          pkgs.rustfmt
          pkgs.rust-cbindgen
          pkgs.cargo-deny
        ];
        nativeCheckInputs = [ pkgs.curl ];
        dontCargoUseSystemLibs = true;
        env = awsLcEnv // {
          CARGO_NET_OFFLINE = "true";
        };
        preCheck = ''
          cargo fmt --all --check
          cargo clippy --workspace --exclude f10-gateway --all-targets --offline -- -D warnings
          ${rtcGrepGuard rtcShippedSources}
          (cd native && cbindgen --config cbindgen.toml --output "$TMPDIR/f10_rtc.h" 2>/dev/null)
          diff -u native/include/f10_rtc.h "$TMPDIR/f10_rtc.h" || {
            echo "native/include/f10_rtc.h is stale: run cbindgen (see native/cbindgen.toml)" >&2
            exit 1
          }
          cargo deny --offline check bans licenses sources
        '';
        installPhase = ''
          runHook preInstall
          install -Dm0644 target/x86_64-unknown-linux-gnu/release/libf10_rtc_native.a $out/lib/libf10_rtc_native.a
          install -Dm0644 native/include/f10_rtc.h $out/include/f10_rtc.h
          runHook postInstall
        '';
      };

      # Cargo.lock (dev-dependencies too) against the pinned RustSec database: cargo-auditable's
      # list doesn't reach a static library.
      rtcNativeAudit =
        pkgs.runCommand "f10-rtc-native-audit" { nativeBuildInputs = [ pkgs.cargo-audit ]; }
          ''
            export HOME=$TMPDIR
            cargo-audit audit --db ${advisory-db} --no-fetch --no-yanked --stale \
              ${lib.concatMapStringsSep " " (id: "--ignore ${id}") (lib.attrNames auditIgnores)} \
              -f ${rtcNativeLock}
            touch $out
          '';

      # lib/<abi>/libf10_rtc_native.a, include/f10_rtc.h and NOTICES.txt. The build fails when a
      # test-only feature or symbol reaches a library, when a library linked into a shared object
      # the way the app links it (16 KB pages, --exclude-libs) has a LOAD segment aligned below
      # 16 KiB or exports more than its own entry point, or when a linked crate has no notice.
      f10-rtc-native-android = pkgs.stdenv.mkDerivation {
        pname = "f10-rtc-native-android";
        version = rtcNativeVersion;
        src = rtcNativeSrc;
        cargoDeps = rtcNativeVendor;
        nativeBuildInputs = [
          rustAndroid
          pkgs.rustPlatform.cargoSetupHook
          pkgs.cargo-ndk
        ];
        env = awsLcEnv // {
          ANDROID_NDK_HOME = ndk;
          CARGO_NET_OFFLINE = "true";
        };
        # Else cargoSetupHook exports AWS_LC_SYS_USE_SYSTEM=1.
        dontCargoUseSystemLibs = true;
        buildPhase = ''
          runHook preBuild
          export CARGO_HOME=$TMPDIR/cargo-home
          mkdir -p "$CARGO_HOME"
          # The staticlib alone: Cargo applies no LTO to a crate that is also an rlib
          # (native/Cargo.toml keeps both for tests), so `build` would skip the profile's fat LTO.
          cargo ndk ${lib.concatMapStringsSep " " (abi: "-t ${abi}") (lib.attrNames androidAbis)} \
            --platform ${androidApi} rustc --release --offline --locked -p f10-rtc-native \
            --lib --crate-type staticlib
          ${lib.concatStrings (
            lib.mapAttrsToList (abi: triple: ''
              features=$(cargo tree -p f10-rtc-native -e normal,build,features --target ${triple} --offline)
              if grep -qE 'test-vectors|test-hooks|_internal_test_exports' <<<"$features"; then
                echo "A test-only feature is on in the ${abi} build" >&2
                exit 1
              fi
              mkdir -p out/lib/${abi} check/${abi}
              # No debug info in the published archive (std's prebuilt objects carry some at any
              # profile setting); panic messages keep file:line without it.
              ${ndkBin}/llvm-strip --strip-debug -o out/lib/${abi}/libf10_rtc_native.a \
                target/${triple}/release/libf10_rtc_native.a
              if ${ndkBin}/llvm-nm out/lib/${abi}/libf10_rtc_native.a 2>/dev/null \
                  | grep -E 'seal_with_ephemeral|open_with_scalar|test_vectors|f10_test_|panic_in_reactor'; then
                echo "A test-only symbol is in the ${abi} library" >&2
                exit 1
              fi
            '') androidAbis
          )}
          runHook postBuild
        '';
        doCheck = true;
        checkPhase = ''
          runHook preCheck
          # A shared object that references every function of the header, linked as the app's
          # Nitro module links the library: the header and the library agree, nothing but the
          # entry point is exported, and every LOAD segment is 16 KiB aligned.
          names=$(grep -E '^(int32_t|uint64_t|void) f10_' native/include/f10_rtc.h \
            | sed -E 's/^[a-z0-9_]+ (f10_[a-z0-9_]+)\(.*/\1/')
          [ "$(wc -l <<<"$names")" -ge 30 ] || { echo "Found too few functions in f10_rtc.h:" $names >&2; exit 1; }
          {
            echo '#include "f10_rtc.h"'
            echo '__attribute__((visibility("default"))) const void *const f10_rtc_entry_points[] = {'
            for name in $names; do echo "  (const void *)$name,"; done
            echo '};'
          } > check/shim.c
          ${lib.concatStrings (
            lib.mapAttrsToList (abi: triple: ''
              so=check/${abi}/libf10rtc.so
              ${ndkBin}/${triple}${androidApi}-clang -shared -fPIC -O2 -fvisibility=hidden \
                -Inative/include -o $so check/shim.c out/lib/${abi}/libf10_rtc_native.a \
                -llog -ldl -lm -lc -Wl,--no-undefined -Wl,--gc-sections -Wl,--exclude-libs,ALL \
                -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384 -Wl,--build-id=sha1
              ${ndkBin}/llvm-readelf -lW $so > check/${abi}/readelf.txt
              awk '$1 == "LOAD" { n++; if (strtonum($NF) < 16384) bad = 1 } END { exit bad || !n }' \
                check/${abi}/readelf.txt || {
                cat check/${abi}/readelf.txt
                echo "A LOAD segment of the ${abi} test library is aligned below 16 KiB" >&2
                exit 1
              }
              exported=$(${ndkBin}/llvm-nm -D --defined-only $so | awk '{ print $3 }')
              if [ "$exported" != f10_rtc_entry_points ]; then
                echo "The ${abi} test library exports more than its entry point:" $exported >&2
                exit 1
              fi
            '') androidAbis
          )}
          runHook postCheck
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p $out/include
          cp -r out/lib $out/
          cp native/include/f10_rtc.h $out/include/
          ${rustNotices {
            crate = "f10-rtc-native";
            triples = lib.attrValues androidAbis;
            intro = [
              "Third-party notices for libf10_rtc_native (F10 Code's mobile RTC library)."
              "It links these Rust crates, each under the licence below."
            ];
            out = "$out/NOTICES.txt";
          }}
          runHook postInstall
        '';
        dontStrip = true;
        dontFixup = true;
      };
      # The published files: each library zstd-compressed (deterministic, single-threaded), and
      # the notices.
      rtcNativeArchive =
        abi:
        pkgs.runCommand "f10-rtc-native-${abi}" { nativeBuildInputs = [ pkgs.zstd ]; } ''
          zstd -19 -T1 -q -c ${f10-rtc-native-android}/lib/${abi}/libf10_rtc_native.a > $out
        '';
      f10-rtc-native-notices = pkgs.runCommand "f10-rtc-native-notices" { } ''
        install -m 0644 ${f10-rtc-native-android}/NOTICES.txt $out
      '';

      # The auth gateway (nix/f10-rtc-native/gateway), one static-pie musl binary per architecture,
      # shipped with every install. The official Rust toolchain with the musl targets and nixpkgs'
      # musl C compilers (pkgsCross's rustPlatform would build rustc from source); the `gateway`
      # profile with a small aws-lc (research r6); cargo-auditable's dependency list for `audit`.
      # The build fails unless the binary is static-pie with a build ID and that list.
      # The libc both binaries link is rust-std's self-contained musl (its `self-contained/libc.a`
      # and crt objects), not nixpkgs' musl, whose headers only compile aws-lc: musl fixes arrive
      # with a Rust toolchain bump, not a nixpkgs bump.
      gatewayVersion = (lib.importTOML ./f10-rtc-native/gateway/Cargo.toml).package.version;
      rustGateway = rustBin.override {
        targets = [
          "x86_64-unknown-linux-musl"
          "aarch64-unknown-linux-musl"
        ];
      };
      # rustc links aarch64 musl with `+crt-static` as a fixed-address `-static -no-pie` with
      # crt1.o (its target spec lacks static-position-independent-executables), so no ASLR; adding
      # `-static-pie` alone keeps crt1.o, which doesn't relocate itself, and segfaults at start.
      # This linker turns that link into static-pie with rust-std's self-relocating rcrt1.o and the
      # PIE crtbeginS.o/crtendS.o, as rustc does for x86_64. It fails if rustc's link line changes.
      staticPieLinker =
        cc:
        pkgs.writeShellScript "static-pie-${cc.targetPrefix}cc" ''
          args=()
          static=0 crt1=0 crtbegin=0 crtend=0
          for arg in "$@"; do
            case $arg in
              @*) echo "static-pie linker: rustc passed a response file ($arg)" >&2; exit 1 ;;
              -static) args+=(-static-pie); static=$((static + 1)) ;;
              -no-pie) ;;
              */self-contained/crt1.o) args+=("''${arg%crt1.o}rcrt1.o"); crt1=$((crt1 + 1)) ;;
              */self-contained/crtbegin.o) args+=("''${arg%crtbegin.o}crtbeginS.o"); crtbegin=$((crtbegin + 1)) ;;
              */self-contained/crtend.o) args+=("''${arg%crtend.o}crtendS.o"); crtend=$((crtend + 1)) ;;
              *) args+=("$arg") ;;
            esac
          done
          if [ "$static$crt1$crtbegin$crtend" != 1111 ]; then
            echo "static-pie linker: unexpected rustc link line: $*" >&2
            exit 1
          fi
          exec ${cc}/bin/${cc.targetPrefix}cc "''${args[@]}"
        '';
      gatewayBinary =
        {
          name,
          triple,
          cc,
          # rustc only links x86_64 musl as static-pie by itself.
          staticPieWrapper ? false,
          rebuild ? false,
        }:
        let
          envTriple = lib.toUpper (lib.replaceStrings [ "-" ] [ "_" ] triple);
          ccTriple = lib.replaceStrings [ "-" ] [ "_" ] triple;
        in
        pkgs.stdenv.mkDerivation {
          inherit name;
          src = rtcNativeSrc;
          cargoDeps = rtcNativeVendor;
          nativeBuildInputs = [
            rustGateway
            pkgs.rustPlatform.cargoSetupHook
            pkgs.cargo-auditable
            cc
            pkgs.binutils-unwrapped
          ];
          dontCargoUseSystemLibs = true;
          env =
            awsLcEnv
            // {
              CARGO_NET_OFFLINE = "true";
              AWS_LC_SYS_SMALL = "1";
              "CARGO_TARGET_${envTriple}_LINKER" =
                if staticPieWrapper then "${staticPieLinker cc}" else "${cc.targetPrefix}cc";
              "CARGO_TARGET_${envTriple}_RUSTFLAGS" = lib.concatStringsSep " " (
                [
                  "-Ctarget-feature=+crt-static"
                  "-Clink-arg=-Wl,--build-id=sha1"
                ]
                ++ lib.optional staticPieWrapper "-Crelocation-model=pie"
              );
              "CC_${ccTriple}" = "${cc.targetPrefix}cc";
              "AR_${ccTriple}" = "${cc.targetPrefix}ar";
            }
            # A second, otherwise identical derivation for the reproducibility check.
            // lib.optionalAttrs rebuild { F10_REBUILD = "1"; };
          buildPhase = ''
            runHook preBuild
            export CARGO_HOME=$TMPDIR/cargo-home
            mkdir -p "$CARGO_HOME"
            # `dev` drops the fence (design §12): refuse it however it got into the feature graph.
            features=$(cargo tree -p f10-gateway -e normal --target ${triple} --offline --locked \
              --depth 0 --prefix none --format 'features=[{f}]')
            if ! [[ "$features" =~ ^features=\[[a-z0-9_,-]*\]$ ]] || [[ "$features" =~ [[,]dev[],] ]]; then
              echo "The release f10-gateway (${triple}) must not have the dev feature: $features" >&2
              exit 1
            fi
            cargo auditable build --offline --locked --profile gateway -p f10-gateway \
              --bin f10-gateway --target ${triple}
            runHook postBuild
          '';
          installPhase = ''
            runHook preInstall
            binary=target/${triple}/gateway/f10-gateway
            header=$(readelf -hW $binary)
            segments=$(readelf -lW $binary)
            dynamic=$(readelf -dW $binary)
            if grep -q INTERP <<<"$segments" || grep -q NEEDED <<<"$dynamic"; then
              echo "f10-gateway (${triple}) is not static" >&2
              exit 1
            fi
            grep -q 'Type: *DYN' <<<"$header" || {
              echo "f10-gateway (${triple}) is not position-independent (no ASLR)" >&2
              exit 1
            }
            readelf -nW $binary | grep -q 'Build ID' || {
              echo "f10-gateway (${triple}) has no build ID" >&2
              exit 1
            }
            readelf -SW $binary | grep -q '\.dep-v0' || {
              echo "f10-gateway (${triple}) has no cargo-auditable dependency list" >&2
              exit 1
            }
            install -m 0755 $binary $out
            runHook postInstall
          '';
          dontFixup = true;
        };
      gatewayX64 = {
        name = "f10-gateway";
        triple = "x86_64-unknown-linux-musl";
        cc = pkgs.pkgsStatic.stdenv.cc;
      };
      gatewayArm64 = {
        name = "f10-gateway-arm64";
        triple = "aarch64-unknown-linux-musl";
        cc = pkgs.pkgsCross.aarch64-multiplatform-musl.stdenv.cc;
        staticPieWrapper = true;
      };
      f10-gateway = gatewayBinary gatewayX64;
      f10-gateway-arm64 = gatewayBinary gatewayArm64;

      # `run --dev` (design §12) for `vp run gateway`: a debug build for the host, never published.
      f10-gateway-dev = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-gateway-dev";
        version = gatewayVersion;
        src = rtcNativeSrc;
        cargoLock.lockFile = rtcNativeLock;
        cargoBuildFlags = [
          "-p"
          "f10-gateway"
          "--bin"
          "f10-gateway"
        ];
        buildFeatures = [ "dev" ];
        buildType = "debug";
        doCheck = false;
        dontCargoUseSystemLibs = true;
        env = awsLcEnv;
      };

      f10-gateway-notices = pkgs.stdenv.mkDerivation {
        name = "f10-gateway-notices";
        src = rtcNativeSrc;
        cargoDeps = rtcNativeVendor;
        nativeBuildInputs = [
          rustGateway
          pkgs.rustPlatform.cargoSetupHook
        ];
        env.CARGO_NET_OFFLINE = "true";
        buildPhase = ''
          export CARGO_HOME=$TMPDIR/cargo-home
          mkdir -p "$CARGO_HOME"
          ${rustNotices {
            crate = "f10-gateway";
            triples = [
              gatewayX64.triple
              gatewayArm64.triple
            ];
            intro = [
              "Third-party notices for f10-gateway (F10 Code's auth gateway)."
              "It links these Rust crates, each under the licence below."
            ];
            out = "$out";
          }}
        '';
        dontInstall = true;
        dontFixup = true;
      };

      # The gateway's tests (with and without `dev`), rustfmt, clippy, the DTLS grep and cargo-deny;
      # then the release binaries, arm64 under qemu-user: each starts, its `--version` has no `+dev`,
      # it refuses `run --dev` as an unknown flag (exit 2), and builds bit for bit the same twice.
      gatewayTests = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-gateway-tests";
        version = gatewayVersion;
        src = rtcNativeSrc;
        cargoLock.lockFile = rtcNativeLock;
        cargoBuildFlags = [
          "-p"
          "f10-gateway"
        ];
        cargoTestFlags = [
          "-p"
          "f10-gateway"
        ];
        buildType = "debug";
        checkType = "debug";
        nativeBuildInputs = [
          pkgs.clippy
          pkgs.rustfmt
          pkgs.cargo-deny
        ];
        # Remote-session tests run in a network namespace of their own (the sandbox has only `lo`);
        # without user namespaces they fail instead of skipping.
        nativeCheckInputs = [
          pkgs.util-linux
          pkgs.iproute2
        ];
        dontCargoUseSystemLibs = true;
        env = awsLcEnv // {
          CARGO_NET_OFFLINE = "true";
          F10_REQUIRE_REMOTE_TESTS = "1";
        };
        preCheck = ''
          cargo fmt --all --check
          cargo clippy -p f10-gateway --all-targets --offline -- -D warnings
          cargo clippy -p f10-gateway --all-targets --features dev --offline -- -D warnings
          ${rtcGrepGuard rtcShippedSources}
          cargo deny --offline check bans licenses sources
          cargo test -p f10-gateway --features dev --offline
        '';
        installPhase = "touch $out";
      };
      gatewayCheck = pkgs.runCommand "f10-gateway-check" { } ''
        ${lib.concatMapStrings
          (gateway: ''
            ${gateway} --version > version
            cat version
            if grep -q '+dev' version; then
              echo "${gateway} is a dev build" >&2
              exit 1
            fi
            set +e
            ${gateway} run --dev --link-fd 8 --state s --node-state n -- true 2>stderr
            code=$?
            set -e
            if [ $code != 2 ] || ! grep -q 'unknown flag --dev' stderr; then
              cat stderr
              echo "${gateway} must refuse run --dev as an unknown flag (exit $code)" >&2
              exit 1
            fi
          '')
          [
            "${f10-gateway}"
            "${pkgs.qemu-user}/bin/qemu-aarch64 ${f10-gateway-arm64}"
          ]
        }
        ${lib.concatMapStrings
          (arch: ''
            cmp ${gatewayBinary arch} ${gatewayBinary (arch // { rebuild = true; })} || {
              echo "${arch.name} is not reproducible" >&2
              exit 1
            }
          '')
          [
            gatewayX64
            gatewayArm64
          ]
        }
        echo ${gatewayTests} > $out
      '';

      # RustSec advisories that don't apply to the binaries, each with the reason.
      # `ring` sits in Cargo.lock and so in the gateway's embedded dependency list, though it is never
      # compiled: rustls-webpki's weak `ring?/alloc` feature records it. If a ring advisory fails the
      # audit, ignore it here with that reason and keep deny.toml's ring ban, which checks the real
      # feature graph and fails if a bump ever links ring.
      auditIgnores = { };
      # Go advisories (GO-YYYY-NNNN) that govulncheck finds called but don't apply, each with the
      # reason. govulncheck has no ignore flag, so the audit filters its JSON findings.
      govulncheckIgnores = {
        # encoding/json error blowup on malicious input, fixed in Go 1.27.5. The sidecar's only
        # decode is parseConfig (sidecar.go) on the server's CONFIG frame from stdin; Pion's JSON
        # methods (stats, policy enums, ICEServer) are never called, and peers' SDP/ICE isn't JSON.
        # Drop at the nixpkgs bump that brings Go >= 1.27.5.
        "GO-2026-7038" = "decodes only its parent's JSON";
      };

      # Checks the binaries given against the advisory DBs: Rust ones against RustSec, from the
      # dependency list cargo-auditable embeds (or a Cargo.lock given instead), and Go ones with
      # govulncheck, from their build info and symbols. A sandboxed check could not fetch the DBs,
      # so this is an app.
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
          locks=()
          findings=$(mktemp)
          trap 'rm -f "$findings"' EXIT
          for file in "$@"; do
            # A static library carries no cargo-auditable list, so its Cargo.lock is audited.
            if [[ "$file" == *Cargo.lock ]]; then
              locks+=("$file")
              continue
            fi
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
          for lock in "''${locks[@]}"; do
            cargo-audit audit ${
              lib.concatMapStringsSep " " (id: "--ignore ${id}") (lib.attrNames auditIgnores)
            } -f "$lock"
          done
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
        inherit f10-rtc-native-host f10-rtc-native-android f10-rtc-native-notices;
        f10-rtc-native-arm64-v8a = rtcNativeArchive "arm64-v8a";
        f10-rtc-native-x86_64 = rtcNativeArchive "x86_64";
        inherit
          f10-gateway
          f10-gateway-arm64
          f10-gateway-dev
          f10-gateway-notices
          ;
      };

      checks.x86_64-linux.f10-rtc-peer-notices = rtcPeerNotices;
      checks.x86_64-linux.f10-rtc-native = f10-rtc-native-host;
      checks.x86_64-linux.f10-rtc-native-android = f10-rtc-native-android;
      checks.x86_64-linux.f10-rtc-native-audit = rtcNativeAudit;
      checks.x86_64-linux.f10-gateway = gatewayCheck;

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
