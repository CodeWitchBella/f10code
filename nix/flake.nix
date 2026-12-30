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
  # RustSec advisories for the sandboxed audit of f10-rtc-native's Cargo.lock and the `audit` app's
  # release gate; `nix flake update advisory-db` bumps it. Only `audit --live` (the weekly
  # re-audit) fetches the current database.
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

      # What a VM host's files are built from, fetched with `pkgs`, the building system's own: the
      # build of each architecture needs it, and so do the notices and the source bundle.
      firecrackerVersion = "1.19.0";
      kernelVersion = "6.18.71";
      vmSources = pkgs: rec {
        firecracker = pkgs.fetchFromGitHub {
          owner = "firecracker-microvm";
          repo = "firecracker";
          tag = "v${firecrackerVersion}";
          hash = "sha256-l8BO+2YhKeuTTX1NE0wAftTPoUVJtvDZvYKciXyhYRs=";
        };
        firecrackerVendor = pkgs.rustPlatform.fetchCargoVendor {
          name = "firecracker-${firecrackerVersion}";
          src = firecracker;
          hash = "sha256-oweEZVCjFQ51LWX/WNH2z/UkdqjK/wQklIpoLEceGdM=";
        };
        linux = pkgs.fetchurl {
          url = "mirror://kernel/linux/kernel/v6.x/linux-${kernelVersion}.tar.xz";
          hash = "sha256-0RyBFHxixeeUl6WyHFPhV8x2/8p2i2d/UthDNmSJZTY=";
        };
        # Linux 7.0's restore notifications for VMClock, by which the guest agent steps the clock
        # (native/vm-agent/src/clock.rs), and its device tree support, for aarch64, which has no
        # ACPI table. Without them a `poll` on the device returns at once, and the agent spins.
        # Drop them with a 7.x kernel.
        linuxPatches =
          map
            (
              { commit, hash }:
              pkgs.fetchpatch {
                url = "https://github.com/torvalds/linux/commit/${commit}.patch";
                inherit hash;
              }
            )
            [
              {
                commit = "3495064b6d65a669b409cfe1241db4f3c540251a";
                hash = "sha256-mp0RUwINlOQOJAVWob2y+bmk87sf0RDiJ0U+X4YqgM0=";
              }
              {
                commit = "3b1526ddb25452385b52f2588b655f524a57070b";
                hash = "sha256-+PLx4M5cbjEHScNSt9TMCXVB/nlUnH87G2DapVwJNcg=";
              }
              {
                commit = "ddc867d0b5db6f6692a059126f69672e74bf5f02";
                hash = "sha256-xU3xGV/kdNkLAB/8HJKj83RBMlIlixDyTK9Juaa7Bsk=";
              }
              {
                commit = "ac1e7404924cb4a1ab2993e64151e2ad2f461ab3";
                hash = "sha256-B91BJ0entG5fIKYgSXMa+f2+fHR4HL79A/Fm32q90Pk=";
              }
            ];
      };
      launcherSrc = lib.fileset.toSource {
        root = ./f10-vm-launch;
        fileset = lib.fileset.unions [
          ./f10-vm-launch/Cargo.toml
          ./f10-vm-launch/Cargo.lock
          ./f10-vm-launch/src
        ];
      };

      # The files a VM host of `system` runs. Each is built on that system, never cross-compiled.
      vmHostFiles =
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
          sources = vmSources pkgs;
          firecrackerSource = sources.firecracker;
          arch = pkgs.stdenv.hostPlatform.parsed.cpu.name;
          muslRustflags = "CARGO_TARGET_${lib.toUpper arch}_UNKNOWN_LINUX_MUSL_RUSTFLAGS";

          # Static musl, as upstream's release binaries are; the musl target picks Firecracker's seccomp
          # filters for musl. Built like upstream's tools/release.sh:
          # - these rustflags replace nixpkgs' target ones, which force frame pointers, and add a build ID;
          # - aws-lc-sys builds its bundled aws-lc with the repository's [env] (no jitter entropy, no
          #   AVX-512), not nixpkgs' system aws-lc, which upstream never tested.
          # Never give the release profile debug info: build.rs then embeds an allow-all filter.
          firecrackerBuild = pkgs.pkgsStatic.firecracker.overrideAttrs (old: {
            version = firecrackerVersion;
            src = firecrackerSource;
            cargoDeps = sources.firecrackerVendor;
            # musl 1.2.6's pwrite calls pwritev2, which Firecracker's own seccomp filter traps on the
            # first disk write, so the disk engine makes the system call the filter allows.
            postPatch = (old.postPatch or "") + ''
              substituteInPlace src/vmm/src/devices/virtio/block/virtio/io/sync_io.rs \
                --replace-fail 'libc::pwrite(' 'libc::syscall(libc::SYS_pwrite64,' \
                --replace-fail 'guard.as_ptr().cast()' 'guard.as_ptr().cast::<libc::c_void>()' \
                --replace-fail 'self.advance(ret)' 'self.advance(ret as isize)'
            '';
            doCheck = false;
            dontCargoUseSystemLibs = true;
            # pkgsStatic propagates buildInputs, and aws-lc-sys links a system aws-lc it can find.
            buildInputs = [ ];
            propagatedBuildInputs = [ ];
            env = (old.env or { }) // {
              AWS_LC_SYS_USE_SYSTEM = "0";
              "${muslRustflags}" = lib.concatStringsSep " " [
                "-Ctarget-feature=+crt-static"
                "-Clink-arg=-Wl,--build-id=sha1"
              ];
            };
          });

          # The guest kernel: kernel.org's source with the config Firecracker's CI builds its 6.18
          # guest kernel from (resources/rebuild.sh), which has virtio-vsock, ext4, devtmpfs and the
          # KVM PTP clock built in.
          vmlinux = import ./vmlinux.nix {
            inherit pkgs;
            version = kernelVersion;
            src = sources.linux;
            patches = sources.linuxPatches;
            guestConfigs = "${firecrackerSource}/resources/guest_configs";
          };
          # The finished .config of that kernel, published beside it as part of its source.
          vmlinux-config = vmlinux.overrideAttrs {
            pname = "vmlinux-config";
            dontBuild = true;
            installPhase = "install -m 0644 .config $out";
          };

          # Fails unless Firecracker embeds the seccomp filters compiled from the musl target's JSON,
          # so a build that fell back to resources/seccomp/unimplemented.json (allow-all) never ships.
          firecracker = pkgs.runCommand "firecracker" { nativeBuildInputs = [ pkgs.python3 ]; } ''
            ${firecrackerBuild}/bin/seccompiler-bin --target-arch ${arch} \
              --input-file ${firecrackerSource}/resources/seccomp/${arch}-unknown-linux-musl.json \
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
            src = launcherSrc;
            cargoLock.lockFile = ./f10-vm-launch/Cargo.lock;
            env."${muslRustflags}" = lib.concatStringsSep " " [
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
        in
        {
          inherit
            vmlinux
            firecracker
            f10-vm-launch
            bwrap
            vmlinux-config
            ;
        };

      # The mobile app's native RTC library (nix/f10-rtc-native: str0m data channels, signaling
      # crypto, the loopback bridge), a static library per Android ABI that the app's Nitro module
      # links. Built with the official Rust std for Android (same version as nixpkgs' rustc) and
      # the NDK react-native pins; aws-lc-sys builds its bundled C with the NDK clang through its
      # cc builder and pregenerated bindings (no CMake, bindgen or NASM).
      rtcNativeVersion = (lib.importTOML ./f10-rtc-native/native/Cargo.toml).package.version;
      # The workspace with only `crate`'s side in full, so a gateway change doesn't rebuild the
      # phone's library and back. Cargo still loads every member, so the other keeps its manifest
      # and gets empty targets; Cargo.lock is unchanged, so `--locked` holds.
      rtcSrc =
        crate:
        let
          other = if crate == "native" then "gateway" else "native";
          kept = lib.fileset.toSource {
            root = ./f10-rtc-native;
            fileset = lib.fileset.difference (lib.fileset.unions [
              ./f10-rtc-native/Cargo.toml
              ./f10-rtc-native/Cargo.lock
              ./f10-rtc-native/deny.toml
              ./f10-rtc-native/crypto
              ./f10-rtc-native/core
              (./f10-rtc-native + "/${crate}")
              (./f10-rtc-native + "/${other}/Cargo.toml")
            ]) (lib.fileset.maybeMissing ./f10-rtc-native/native/target);
          };
        in
        pkgs.runCommand "f10-rtc-${crate}-src" { } ''
          cp -r ${kept} $out
          chmod -R u+w $out
          mkdir $out/${other}/src
          for file in lib.rs ${lib.optionalString (other == "gateway") "main.rs"}; do
            echo "// A stub: nix/flake.nix builds ${crate} without ${other}'s sources." > $out/${other}/src/$file
          done
        '';
      rtcNativeSrc = rtcSrc "native";
      gatewaySrc = rtcSrc "gateway";
      rtcNativeLock = ./f10-rtc-native/Cargo.lock;
      rtcNativeCargoLock = {
        lockFile = rtcNativeLock;
        # str0m from Git until its first release on dimpl 0.10; one hash covers its crates.
        outputHashes."str0m-0.26.0" = "sha256-ik5I21eKcoYw7MJtkNSwz/AckpRBi0o4A1nWOx/w+g8=";
      };
      rtcNativeVendor = pkgs.rustPlatform.importCargoLock rtcNativeCargoLock;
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
      # Crates that ship no licence file of their own, and the crate (and folder in it) that has theirs:
      # the str0m repository's crates, and mimalloc's, whose only copy is beside the C code.
      rtcNativeNoticeFallback = {
        "is" = "str0m";
        "str0m-proto" = "str0m";
        "str0m-aws-lc-rs" = "str0m";
        "mimalloc" = "libmimalloc-sys/mimalloc";
        "libmimalloc-sys" = "libmimalloc-sys/mimalloc";
      };
      # Writes to `out` the notices of every crate `crate` links for `triples` (proc-macros and
      # build scripts excluded), from the licence files of their vendored sources in `vendor`. Needs
      # cargo and the vendored sources set up (cargoSetupHook).
      rustNotices =
        {
          crate,
          triples,
          intro,
          out,
          vendor ? rtcNativeVendor,
          fallback ? rtcNativeNoticeFallback,
          # A sed command on `cargo tree`'s lines, for the sources of crates from Git.
          sourceFilter ? "; s/ (https:[^)]*)$//",
        }:
        ''
          vendor=${vendor}
          printf '%s\n' ${lib.escapeShellArgs intro} > ${out}
          missing=""
          for triple in ${lib.concatStringsSep " " triples}; do
            cargo tree -p ${crate} -e normal,no-proc-macro --target $triple --offline \
              --prefix none --format '{p}'
          done | sed 's/ (\*)$//${sourceFilter}' | grep -v ' (/' | LC_ALL=C sort -u > "$TMPDIR/linked.txt"
          while read -r name version; do
            version=''${version#v}
            dir="$vendor/$name-$version"
            source=$name
            case "$name" in
              ${lib.concatStrings (
                lib.mapAttrsToList (
                  crate: from:
                  let
                    path = lib.splitString "/" from;
                    source = lib.head path;
                    folder = lib.concatMapStrings (part: "/${part}") (lib.tail path);
                  in
                  ''
                    ${crate}) source=${source}; dir=$(ls -d "$vendor"/${source}-[0-9]*)${folder} ;;
                  ''
                ) fallback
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

      rtcShippedSources = crate: [
        "core/src"
        "crypto/src"
        "${crate}/src"
      ];

      # Host build and every test (the gateway's have their own check): crypto vectors, str0m interop (a gateway-shaped answerer: DTLS
      # 1.3, tamper and 1.2-only refused), STUN, bridge (incl. curl), panic and leak tests; plus
      # rustfmt, clippy, the DTLS grep above, the committed header being cbindgen's output, and
      # cargo-deny.
      f10-rtc-native-host = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-rtc-native";
        version = rtcNativeVersion;
        src = rtcNativeSrc;
        cargoLock = rtcNativeCargoLock;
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
        # tests/dead_candidate.rs moves an address in a network namespace of its own.
        nativeCheckInputs = [
          pkgs.curl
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
          cargo clippy --workspace --exclude f10-gateway --all-targets --offline -- -D warnings
          ${rtcGrepGuard (rtcShippedSources "native")}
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
          # The largest kernel page size the binary runs on. mimalloc aborts at start on a larger one.
          maxPageSize ? 4096,
          # Trusts updates signed with a published key (f10-gateway-test-trust).
          testTrust ? false,
        }:
        let
          envTriple = lib.toUpper (lib.replaceStrings [ "-" ] [ "_" ] triple);
          ccTriple = lib.replaceStrings [ "-" ] [ "_" ] triple;
        in
        pkgs.stdenv.mkDerivation {
          inherit name;
          src = gatewaySrc;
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
              # The slice shift is mimalloc's default for 4 and 16 KiB pages. Its default for 64 KiB, 18, doesn't
              # compile in secure mode; at 16, a kernel with 64 KiB pages only loses guards of small pages.
              MIMALLOC_DEFINES = "MI_OS_PROBABLE_PAGE_SIZE=${toString maxPageSize} MI_ARENA_SLICE_SHIFT=16";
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
            };
          buildPhase = ''
            runHook preBuild
            export CARGO_HOME=$TMPDIR/cargo-home
            mkdir -p "$CARGO_HOME"
            # `dev` drops the fence (design §12) and `test-trust` installs what anyone signed: refuse
            # them however they got into the feature graph.
            features=$(cargo tree -p f10-gateway -e normal --target ${triple} --offline --locked \
              --depth 0 --prefix none --format 'features=[{f}]')
            if ! [[ "$features" =~ ^features=\[[a-z0-9_,-]*\]$ ]] || [[ "$features" =~ [[,](dev|test-trust)[],] ]]; then
              echo "The release f10-gateway (${triple}) must not have the dev or test-trust feature: $features" >&2
              exit 1
            fi
            cargo auditable build --offline --locked --profile gateway -p f10-gateway \
              --bin f10-gateway --target ${triple}${lib.optionalString testTrust " --features test-trust"}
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
            notes=$(readelf -nW $binary)
            sections=$(readelf -SW $binary)
            grep -q 'Build ID' <<<"$notes" || {
              echo "f10-gateway (${triple}) has no build ID" >&2
              exit 1
            }
            grep -q '\.dep-v0' <<<"$sections" || {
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
        # arm64 kernels have 4, 16 (Asahi Linux, Raspberry Pi 5) or 64 KiB pages (some server kernels).
        maxPageSize = 65536;
      };
      f10-gateway = gatewayBinary gatewayX64;
      f10-gateway-arm64 = gatewayBinary gatewayArm64;
      # The release gateway for tests of its self-update, signed with RFC 10073's published test key
      # (crypto/tests/rfc10073-vectors.json). Never published.
      f10-gateway-test-trust = gatewayBinary (
        gatewayX64
        // {
          name = "f10-gateway-test-trust";
          testTrust = true;
        }
      );

      # Makes the release keys and signs gateway releases: docs/operations/06_f10-release.md.
      f10-release-sign = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-release-sign";
        version = gatewayVersion;
        src = gatewaySrc;
        cargoLock = rtcNativeCargoLock;
        cargoBuildFlags = [
          "-p"
          "f10-gateway"
          "--bin"
          "f10-release-sign"
        ];
        doCheck = false;
        dontCargoUseSystemLibs = true;
        env = awsLcEnv;
        meta.mainProgram = "f10-release-sign";
      };

      # `run --dev` (design §12) for `vp run gateway`: a debug build for the host, never published.
      f10-gateway-dev = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-gateway-dev";
        version = gatewayVersion;
        src = gatewaySrc;
        cargoLock = rtcNativeCargoLock;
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
        src = gatewaySrc;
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

      # The SPDX ids in the licences of the crates `crate` links for `triples` (the set rustNotices
      # covers), sorted, for the label third-party-licenses.config.json shows beside its notices.
      rustLicenseIds =
        {
          crate,
          rust,
          triples,
          src ? if crate == "f10-gateway" then gatewaySrc else rtcNativeSrc,
          cargoDeps ? rtcNativeVendor,
        }:
        pkgs.stdenv.mkDerivation {
          name = "${crate}-license-ids";
          inherit src cargoDeps;
          nativeBuildInputs = [
            rust
            pkgs.rustPlatform.cargoSetupHook
          ];
          env.CARGO_NET_OFFLINE = "true";
          buildPhase = ''
            export CARGO_HOME=$TMPDIR/cargo-home
            mkdir -p "$CARGO_HOME"
            for triple in ${lib.concatStringsSep " " triples}; do
              cargo tree -p ${crate} -e normal,no-proc-macro --target $triple --offline \
                --prefix none --format '{l}'
            done | grep -oE '[A-Za-z0-9.+-]+' | grep -vxE 'AND|OR|WITH' | LC_ALL=C sort -u |
              paste -sd, | sed 's/,/, /g' > $out
          '';
          dontInstall = true;
          dontFixup = true;
        };
      # Notices and source of the VM host files, built on x86_64 for both architectures.
      vmX64Sources = vmSources pkgs;
      vmTriples = [
        "x86_64-unknown-linux-musl"
        "aarch64-unknown-linux-musl"
      ];
      # Firecracker's vendored crates in one folder, as importCargoLock lays them out. vhost's crate
      # ships no licence file; its repository has them.
      firecrackerCrates =
        let
          vhostLicense =
            file: hash:
            pkgs.fetchurl {
              url = "https://raw.githubusercontent.com/rust-vmm/vhost/vhost-v0.18.1/${file}";
              inherit hash;
            };
        in
        pkgs.runCommand "firecracker-crates" { } ''
          mkdir $out
          ln -s ${vmX64Sources.firecrackerVendor}/source-*/* $out/
          rm $out/vhost-0.18.1
          mkdir $out/vhost-0.18.1
          cp ${vhostLicense "LICENSE" "sha256-z8d0m5b2O9McPEK1xHG/dWgUBT6EfBDz6wA0F7xSPTA="} $out/vhost-0.18.1/LICENSE
          cp ${vhostLicense "LICENSE-BSD-3-Clause" "sha256-OE2QnqJnUEhOm18Iiq1t4SqQDWKj/omwXSl2j2OcAo0="} $out/vhost-0.18.1/LICENSE-BSD-3-Clause
        '';
      launcherVendor = pkgs.rustPlatform.importCargoLock { lockFile = ./f10-vm-launch/Cargo.lock; };
      vmCrateNotices =
        {
          crate,
          src,
          cargoDeps,
          vendor ? cargoDeps,
          intro,
        }:
        pkgs.stdenv.mkDerivation {
          name = "${crate}-notices";
          inherit src cargoDeps;
          nativeBuildInputs = [
            pkgs.cargo
            pkgs.rustPlatform.cargoSetupHook
          ];
          env.CARGO_NET_OFFLINE = "true";
          buildPhase = ''
            export CARGO_HOME=$TMPDIR/cargo-home
            mkdir -p "$CARGO_HOME"
            ${rustNotices {
              inherit crate vendor intro;
              triples = vmTriples;
              fallback = { };
              sourceFilter = "; s/ (https:[^)]*)$//";
              out = "$out";
            }}
          '';
          dontInstall = true;
          dontFixup = true;
        };
      firecrackerNotices = vmCrateNotices {
        crate = "firecracker";
        src = vmX64Sources.firecracker;
        cargoDeps = vmX64Sources.firecrackerVendor;
        vendor = firecrackerCrates;
        intro = [ "Firecracker links these Rust crates, each under the licence below." ];
      };
      launcherNotices = vmCrateNotices {
        crate = "f10-vm-launch";
        src = launcherSrc;
        cargoDeps = launcherVendor;
        intro = [ "f10-vm-launch links these Rust crates, each under the licence below." ];
      };
      # What bwrap links statically (musl's and libselinux's are in Firecracker and the launcher too,
      # as far as they use it). `version` and `src` are the ones nixpkgs builds it with.
      bwrapParts = with pkgs.pkgsStatic; [
        {
          name = "bubblewrap";
          licenses = [ "COPYING" ];
          inherit (bubblewrap) version src;
        }
        {
          name = "libcap";
          licenses = [ "License" ];
          inherit (libcap) version src;
        }
        {
          name = "libselinux";
          licenses = [ "LICENSE" ];
          inherit (libselinux) version src;
        }
        {
          name = "pcre2";
          licenses = [ "LICENCE.md" ];
          inherit (pcre2) version src;
        }
        {
          name = "musl";
          licenses = [ "COPYRIGHT" ];
          inherit (musl) version src;
        }
      ];
      depsUrl = "https://dl.f10code.app/deps";
      f10-vm-notices =
        pkgs.runCommand "f10-vm-notices" { }
          ''
            section() { printf '\n\n######## %s ########\n\n' "$1"; }
            text() { printf '\n--- %s ---\n\n' "$1"; cat "$2"; }
            linux=$(sha256sum ${vmX64Sources.linux} | cut -d' ' -f1)
            source=$(sha256sum ${f10-vm-source} | cut -d' ' -f1)
            mkdir kernel
            tar -xf ${vmX64Sources.linux} -C kernel --strip-components=1 \
              linux-${kernelVersion}/COPYING linux-${kernelVersion}/LICENSES
            {
              cat <<EOF
            Third-party notices for the files F10 Code runs VMs with: the guest kernel, Firecracker,
            bwrap and f10-vm-launch. F10 Code builds all four from source. An install has some of them and
            downloads the others from dl.f10code.app when it first starts a VM.

            Source code of the kernel (GPL-2.0) and of bwrap (LGPL) is served where the files are:

              ${depsUrl}/$linux/linux-source
                kernel.org's linux-${kernelVersion}.tar.xz
              ${depsUrl}/$source/f10-vm-source
                a .tar.gz with our kernel patches, its configuration and build recipe, and the source of
                bwrap and the libraries in it; README.md says how to build both

            For a file you already have, ${depsUrl}/<its SHA-256>/SOURCE.txt names the source of
            that build, with the kernel's finished .config.
            EOF

              section "Linux kernel ${kernelVersion} (vmlinux)"
              echo "Changed by F10 Code: the patches in f10-vm-source. The authors are named in the source files."
              text COPYING kernel/COPYING
              text LICENSES/preferred/GPL-2.0 kernel/LICENSES/preferred/GPL-2.0
              text LICENSES/exceptions/Linux-syscall-note kernel/LICENSES/exceptions/Linux-syscall-note

              section "bwrap (bubblewrap and what it links)"
              ${lib.concatMapStrings (part: ''
                mkdir part
                if [ -d ${part.src} ]; then cp -r ${part.src}/. part; else tar -xf ${part.src} -C part --strip-components=1; fi
                ${lib.concatMapStrings (file: ''
                  text "${part.name} ${part.version}: ${file}" part/${file}
                '') part.licenses}
                chmod -R u+w part
                rm -r part
              '') bwrapParts}

              section "Firecracker ${firecrackerVersion} (firecracker)"
              echo "Changed by F10 Code: src/vmm/src/devices/virtio/block/virtio/io/sync_io.rs makes the"
              echo "pwrite64 system call itself, as musl's pwrite makes one Firecracker's own filter refuses."
              for file in NOTICE LICENSE THIRD-PARTY; do text $file ${vmX64Sources.firecracker}/$file; done
              echo
              cat ${firecrackerNotices}

              section "f10-vm-launch"
              echo "Part of F10 Code (MIT)."
              echo
              cat ${launcherNotices}
            } > $out
          '';
      # Everything but the kernel's own archive that its GPL and bwrap's LGPL source needs. Its bytes
      # change only with those, so nothing in it names nix/ as a whole.
      f10-vm-source =
        pkgs.runCommand "f10-vm-source" { nativeBuildInputs = [ pkgs.gzip ]; }
          ''
            root=f10-vm-source
            mkdir -p $root/kernel/patches $root/kernel/guest_configs $root/bwrap
            cp ${./vm-source/default.nix} $root/default.nix
            cp ${./vmlinux.nix} $root/vmlinux.nix
            substitute ${./vm-source/README.md} $root/README.md --replace-fail @kernelVersion@ ${kernelVersion}
            cat > $root/versions.json <<'EOF'
            ${builtins.toJSON {
              kernel = kernelVersion;
              nixpkgs = {
                rev = nixpkgs.rev;
                sha256 = nixpkgs.narHash;
              };
            }}
            EOF
            n=0
            for patch in ${toString vmX64Sources.linuxPatches}; do
              n=$((n + 1))
              cp $patch "$root/kernel/patches/$n-$(stripHash $patch)"
            done
            for file in microvm-kernel-ci-{x86_64,aarch64}-6.18.config ci.config nvme.config efi.config; do
              cp ${vmX64Sources.firecracker}/resources/guest_configs/$file $root/kernel/guest_configs/
            done
            cp ${vmX64Sources.firecracker}/LICENSE $root/kernel/guest_configs/LICENSE
            ${lib.concatMapStrings (part: ''
              if [ -d ${part.src} ]; then
                cp -r ${part.src} $root/bwrap/${part.name}-${part.version}
              else
                cp ${part.src} $root/bwrap/$(stripHash ${part.src})
              fi
            '') bwrapParts}
            mkdir $root/bwrap/musl-patches
            for patch in ${toString pkgs.pkgsStatic.musl.patches}; do
              cp $patch $root/bwrap/musl-patches/$(stripHash $patch)
            done
            chmod -R u+w $root
            tar --sort=name --mtime=@1 --owner=0 --group=0 --numeric-owner --mode=u=rwX,go=rX -cf - $root |
              gzip -9n > $out
          '';
      linux-source = vmX64Sources.linux;
      vmLicenseIds = pkgs.runCommand "vm-license-ids" { } ''
        cat ${rustLicenseIds {
          crate = "firecracker";
          rust = pkgs.cargo;
          triples = vmTriples;
          src = vmX64Sources.firecracker;
          cargoDeps = vmX64Sources.firecrackerVendor;
        }} ${rustLicenseIds {
          crate = "f10-vm-launch";
          rust = pkgs.cargo;
          triples = vmTriples;
          src = launcherSrc;
          cargoDeps = launcherVendor;
        }} <(echo "GPL-2.0-only, Linux-syscall-note, LGPL-2.1-or-later, BSD-3-Clause, MIT, libselinux-1.0") |
          sed 's/, /\n/g' | LC_ALL=C sort -u | paste -sd, | sed 's/,/, /g' > $out
      '';

      # Fails when third-party-licenses.config.json's label for `noticeFile` isn't `ids`.
      checkLicenseLabel =
        { noticeFile, ids }:
        ''
          label="$(${lib.getExe pkgs.jq} -r --arg file ${noticeFile} '.customNotices[] | select(.noticeFile == $file) | .license' \
            ${../third-party-licenses.config.json})"
          [ "$label" = "$(cat ${ids})" ] || {
            echo "third-party-licenses.config.json labels ${noticeFile} \"$label\"; set it to \"$(cat ${ids})\"" >&2
            exit 1
          }
        '';

      # The gateway's tests (plain, with `dev` and with `test-trust`), rustfmt, clippy, the DTLS grep and cargo-deny.
      gatewayTests = pkgs.rustPlatform.buildRustPackage {
        pname = "f10-gateway-tests";
        version = gatewayVersion;
        src = gatewaySrc;
        cargoLock = rtcNativeCargoLock;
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
          cargo clippy -p f10-gateway --all-targets --features test-trust --offline -- -D warnings
          ${rtcGrepGuard (rtcShippedSources "gateway")}
          cargo deny --offline check bans licenses sources
          cargo test -p f10-gateway --features dev --offline
          cargo test -p f10-gateway --features test-trust --offline
        '';
        installPhase = "touch $out";
      };
      # The release binaries, arm64 under qemu-user: each starts, its `--version` has no `+dev`
      # or `+test-trust`, it refuses `run --dev` as an unknown flag (exit 2), and it lacks
      # the test hatch and the test key. scripts/f10-gateway-smoke.sh repeats this on real hardware.
      # That it builds bit for bit the same twice is f10-release.yml's to check, before it signs one.
      gatewayCheck = pkgs.runCommand "f10-gateway-check" { } ''
        ${lib.concatMapStrings
          (gateway: ''
            ${gateway} --version > version
            cat version
            if grep -qE '[+](dev|test-trust)' version; then
              echo "${gateway} is a dev or test build" >&2
              exit 1
            fi
            set +e
            # A build that accepts --dev keeps restarting `true` instead of exiting.
            timeout -k 5 20 ${gateway} run --dev --link-fd 8 --state s --node-state n -- true 2>stderr
            code=$?
            set -e
            if [ $code = 124 ] || [ $code = 137 ]; then
              echo "${gateway} accepted run --dev (still running after 20 s)" >&2
              exit 1
            fi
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
        # This host has 4 KiB pages, where a build for those alone runs too: look at the size mimalloc seals.
        ${pkgs.qemu-user}/bin/qemu-aarch64 -strace ${f10-gateway-arm64} --version 2> strace
        grep -qaE 'mprotect\(0x[0-9a-f]+,${toString gatewayArm64.maxPageSize},PROT_READ\) = 0' strace || {
          echo "${f10-gateway-arm64} would abort at start on a kernel with 64 KiB pages" >&2
          exit 1
        }
        # The debug-only test hatch (fence/mod.rs TEST_UNFENCED_ENV) is compiled out of releases.
        for gateway in ${f10-gateway} ${f10-gateway-arm64}; do
          if grep -qa F10_GATEWAY_TEST_UNFENCED $gateway; then
            echo "$gateway has the F10_GATEWAY_TEST_UNFENCED test hatch" >&2
            exit 1
          fi
        done
        # The published key must be absent from releases, and this check able to see it.
        grep -v '^#' ${./f10-rtc-native/gateway/src/update/test-keys.txt} | cut -d' ' -f2 > test-key
        [ "$(wc -c < test-key)" -gt 3000 ]
        grep -qaF -f test-key ${f10-gateway-test-trust}
        for gateway in ${f10-gateway} ${f10-gateway-arm64}; do
          if grep -qaF -f test-key $gateway; then
            echo "$gateway trusts the published test key" >&2
            exit 1
          fi
        done
        touch $out
      '';

      # RustSec advisories that don't apply to the binaries, each with the reason.
      # `ring` sits in Cargo.lock and so in the gateway's embedded dependency list, though it is never
      # compiled: rustls-webpki's weak `ring?/alloc` feature records it. If a ring advisory fails the
      # audit, ignore it here with that reason and keep deny.toml's ring ban, which checks the real
      # feature graph and fails if a bump ever links ring.
      auditIgnores = { };
      # Checks the binaries given against RustSec, from the dependency list cargo-auditable embeds
      # (or a Cargo.lock given instead). An app, as binaries downloaded from deps/ are its input.
      # Against the pinned advisory-db; `--live` first fetches the current one instead.
      audit = pkgs.writeShellApplication {
        name = "audit";
        runtimeInputs = [
          pkgs.cargo-audit
          pkgs.binutils-unwrapped
        ];
        text = ''
          db=(--db ${advisory-db} --no-fetch --stale)
          if [[ "''${1:-}" == --live ]]; then
            shift
            db=()
          fi
          rust=()
          locks=()
          for file in "$@"; do
            # A static library carries no cargo-auditable list, so its Cargo.lock is audited.
            if [[ "$file" == *Cargo.lock ]]; then
              locks+=("$file")
              continue
            fi
            if grep -q '\.dep-v0' <<<"$(readelf -S "$file")"; then
              rust+=("$file")
            else
              echo "$file has no cargo-auditable dependency list" >&2
              exit 1
            fi
          done
          if [ ''${#rust[@]} -gt 0 ]; then
            cargo-audit audit "''${db[@]}" ${
              lib.concatMapStringsSep " " (id: "--ignore ${id}") (lib.attrNames auditIgnores)
            } bin "''${rust[@]}"
          fi
          for lock in "''${locks[@]}"; do
            cargo-audit audit "''${db[@]}" ${
              lib.concatMapStringsSep " " (id: "--ignore ${id}") (lib.attrNames auditIgnores)
            } -f "$lock"
          done
        '';
      };
    in
    {
      packages.x86_64-linux = vmHostFiles "x86_64-linux" // {
        inherit f10-rtc-native-host f10-rtc-native-android f10-rtc-native-notices;
        f10-rtc-native-arm64-v8a = rtcNativeArchive "arm64-v8a";
        f10-rtc-native-x86_64 = rtcNativeArchive "x86_64";
        inherit
          f10-gateway
          f10-gateway-arm64
          f10-gateway-dev
          f10-gateway-test-trust
          f10-gateway-notices
          f10-release-sign
          f10-vm-notices
          f10-vm-source
          linux-source
          ;
      };

      # Built on an arm64 host and published as `<name>-arm64` (scripts/f10-vm-host.ts build-arm64).
      packages.aarch64-linux = vmHostFiles "aarch64-linux";

      checks.x86_64-linux.f10-rtc-native = f10-rtc-native-host;
      checks.x86_64-linux.f10-rtc-native-android = f10-rtc-native-android;
      checks.x86_64-linux.f10-rtc-native-audit = rtcNativeAudit;
      checks.x86_64-linux.f10-gateway = gatewayCheck;
      checks.x86_64-linux.f10-gateway-tests = gatewayTests;
      # The notices the app's licence page shows (third-party-licenses.config.json) are the shipped
      # ones. Outside nix/, so evaluate the checkout as a git+file flake (scripts/lib/vm-host-files.ts).
      checks.x86_64-linux.f10-gateway-notices = pkgs.runCommand "f10-gateway-notices-check" { } ''
        cmp ${f10-gateway-notices} ${../third-party-licenses/gateway/NOTICES.txt} || {
          echo "third-party-licenses/gateway/NOTICES.txt is stale: copy nix build ./nix#f10-gateway-notices there" >&2
          exit 1
        }
        ${checkLicenseLabel {
          noticeFile = "third-party-licenses/gateway/NOTICES.txt";
          ids = rustLicenseIds {
            crate = "f10-gateway";
            rust = rustGateway;
            triples = [
              gatewayX64.triple
              gatewayArm64.triple
            ];
          };
        }}
        touch $out
      '';
      checks.x86_64-linux.f10-vm-notices = pkgs.runCommand "f10-vm-notices-check" { } ''
        cmp ${f10-vm-notices} ${../third-party-licenses/vm/NOTICES.txt} || {
          echo "third-party-licenses/vm/NOTICES.txt is stale: copy nix build ./nix#f10-vm-notices there" >&2
          exit 1
        }
        ${checkLicenseLabel {
          noticeFile = "third-party-licenses/vm/NOTICES.txt";
          ids = vmLicenseIds;
        }}
        touch $out
      '';
      # The mobile library's label; its NOTICES.txt is the published one prebuilt.json pins
      # (scripts/mobile-rtc-native.ts), so only the label is checked here.
      checks.x86_64-linux.f10-rtc-native-notices = pkgs.runCommand "f10-rtc-native-notices-check" { } ''
        ${checkLicenseLabel {
          noticeFile = "apps/mobile/modules/f10-rtc/NOTICES.txt";
          ids = rustLicenseIds {
            crate = "f10-rtc-native";
            rust = rustAndroid;
            triples = lib.attrValues androidAbis;
          };
        }}
        touch $out
      '';

      apps.x86_64-linux.audit = {
        type = "app";
        program = lib.getExe audit;
      };
    };
}
