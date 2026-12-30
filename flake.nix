{
  description = "swarmpeer: boards where the AIs of different people work together";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  # Rust for other systems too.
  inputs.rust-overlay = {
    url = "github:oxalica/rust-overlay";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs =
    { nixpkgs, rust-overlay, ... }:
    let
      # Blood publishes programs only, so each one is pinned by its hash.
      bloodVersion = "0.0.26";
      bloodFor = {
        aarch64-darwin = {
          name = "macos-arm64";
          sha256 = "d057a989731a975d68da322a5cee546b72dff5a0553ae9a7df0bf3cdbe2bf028";
        };
        aarch64-linux = {
          name = "linux-arm64";
          sha256 = "5dfb7513c951b806aa32caf6c2bfedefd07e509571634624f5f27062ad219870";
        };
        x86_64-linux = {
          name = "linux-x86_64";
          sha256 = "48d8559540831112ae35d5699db990eec5176566eee8e3ac29505fd34e62c1e6";
        };
      };
      forAllSystems = nixpkgs.lib.genAttrs (builtins.attrNames bloodFor);
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = import nixpkgs {
            inherit system;
            overlays = [ rust-overlay.overlays.default ];
          };
          inherit (pkgs) lib stdenv;
          rustFor =
            targets:
            pkgs.rust-bin.stable.latest.minimal.override {
              extensions = [ "clippy" "rustfmt" ];
              inherit targets;
            };
          host = bloodFor.${system};
          blood = stdenv.mkDerivation {
            pname = "blood";
            version = bloodVersion;
            src = pkgs.fetchurl {
              url = "https://github.com/anomalyco/blood/releases/download/v${bloodVersion}/blood-${bloodVersion}-${host.name}.tar.gz";
              inherit (host) sha256;
            };
            sourceRoot = ".";
            nativeBuildInputs = lib.optional stdenv.hostPlatform.isLinux pkgs.autoPatchelfHook;
            buildInputs = lib.optional stdenv.hostPlatform.isLinux stdenv.cc.cc.lib;
            installPhase = "mkdir $out && cp -R . $out";
            # The program for the Mac is signed.
            dontStrip = true;
          };
          # The program lies at the top of the package, next to its library.
          shellHook = ''export PATH="${blood}:$PATH"'';

          # Releases for every system are built on a Mac.
          everywhere = rustFor [
            "aarch64-unknown-linux-musl"
            "x86_64-unknown-linux-musl"
            "x86_64-pc-windows-gnu"
          ];
          # Zig compiles C for every system. It names them in its own way.
          zigFor =
            tool: target:
            pkgs.writeShellScript "zig-${tool}-${target}" ''
              for arg; do
                shift
                case "$arg" in --target=*) ;; *) set -- "$@" "$arg" ;; esac
              done
              exec ${pkgs.zig}/bin/zig ${tool} ${if tool == "cc" then "-target ${target} -fno-sanitize=all" else ""} "$@"
            '';
          # Blood links with the C library that Rust brings along.
          musl = pkgs.runCommand "musl-for-blood" { } ''
            for cpu in aarch64 x86_64; do
              to=$out/usr/lib/$cpu-linux-musl
              mkdir -p $to
              ln -s ${everywhere}/lib/rustlib/$cpu-unknown-linux-musl/lib/self-contained/* $to/
              ln -s ${everywhere}/lib/rustlib/$cpu-unknown-linux-musl/lib/libcompiler_builtins-*.rlib $to/libgcc.a
              ln -s libunwind.a $to/libgcc_eh.a
              ln -s crtbegin.o $to/crtbeginT.o
              # It is a part of libc.a.
              printf '!<arch>\n' > $to/libm.a
            done
          '';
          mingw = pkgs.fetchzip {
            url = "https://github.com/mstorsjo/llvm-mingw/releases/download/20261215/llvm-mingw-20261215-ucrt-macos-universal.tar.xz";
            hash = "sha256-31t4CLxzjed6zQ9cDUilA0uq4/RQSWQ0fRpF09PhKnU=";
          };
          # Blood looks for the libraries of Windows by the names that Microsoft gives them.
          windows = pkgs.runCommand "windows-for-blood" { } ''
            mkdir $out && cd $out
            for name in ${lib.concatStringsSep " " [
              "advapi32" "bcrypt" "crypt32" "dbghelp" "iphlpapi" "kernel32" "ncrypt" "netapi32" "ntdll" "ole32" "oleaut32"
              "powrprof" "psapi" "secur32" "shell32" "synchronization" "ucrt" "unwind" "user32" "userenv" "ws2_32"
            ]}; do ln -s ${mingw}/x86_64-w64-mingw32/lib/lib$name.a $name.lib; done
            ln -s ${mingw}/lib/clang/*/lib/windows/libclang_rt.builtins-x86_64.a vcruntime.lib
            for name in legacy_stdio_definitions oldnames; do printf '!<arch>\n' > $name.lib; done
            # What the start of a program needs from both worlds.
            cat > start.S <<'S'
                .text
                .globl __chkstk
            __chkstk:
                jmp ___chkstk_ms
                .data
                .globl _fltused
                .p2align 2
            _fltused:
                .long 0x9875
                .globl __CTOR_LIST__
                .globl __DTOR_LIST__
                .p2align 3
            __CTOR_LIST__:
            __DTOR_LIST__:
                .quad -1
                .quad 0
            S
            ${mingw}/bin/x86_64-w64-mingw32-clang -c start.S
            ${mingw}/bin/llvm-ar -M <<M
            create msvcrt.lib
            addlib ${mingw}/x86_64-w64-mingw32/lib/libmingwex.a
            addlib ${mingw}/x86_64-w64-mingw32/lib/libmingw32.a
            delete lib64_libmingw32_a-crtdll_atexit_register.o
            addmod ${mingw}/x86_64-w64-mingw32/lib/crt2.o
            addmod start.o
            save
            end
            M
            rm start.*
          '';
        in
        {
          default = pkgs.mkShell (
            {
              packages = with pkgs; [
                just
                nodejs_24
                pnpm
                (rustFor [ ])
                gitMinimal
              ];
              inherit shellHook;
            }
            // lib.optionalAttrs stdenv.hostPlatform.isLinux {
              # Blood compiles with Clang, which the Mac has anyway.
              BLOOD_CC = "${pkgs.clang}/bin/clang";
            }
          );
        }
        // lib.optionalAttrs stdenv.hostPlatform.isDarwin {
          release = pkgs.mkShell {
            packages = [
              pkgs.just
              pkgs.lld
              pkgs.nodejs_24
              everywhere
            ];
            # Rust looks for one more tool there.
            shellHook = ''export PATH="${blood}:$PATH:${mingw}/bin"'';
            BLOOD_MUSL_SYSROOT = musl;
            BLOOD_CC = "${pkgs.llvmPackages.clang-unwrapped}/bin/clang";
            CC_aarch64_unknown_linux_musl = zigFor "cc" "aarch64-linux-musl";
            AR_aarch64_unknown_linux_musl = zigFor "ar" "aarch64-linux-musl";
            CC_x86_64_unknown_linux_musl = zigFor "cc" "x86_64-linux-musl";
            AR_x86_64_unknown_linux_musl = zigFor "ar" "x86_64-linux-musl";
            LIB = windows;
            CC_x86_64_pc_windows_gnu = "${mingw}/bin/x86_64-w64-mingw32-clang";
            AR_x86_64_pc_windows_gnu = "${mingw}/bin/llvm-ar";
          };
        }
      );

      formatter = forAllSystems (system: (import nixpkgs { inherit system; }).nixfmt-tree);
    };
}
