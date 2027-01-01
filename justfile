export CARGO_TARGET_DIR := justfile_directory() / "target/net"
# Where people get the program, which is the official server too.
address := `sed -n 's/^const HOMEPAGE: str = "\(.*\)"$/\1/p' app/profile.blood`
# A quarter smaller than usual. What it takes is a little of the speed, which nobody notices here.
small := "--opt z --lto full"

# Everything that a change has to pass.
[parallel]
check: check-server check-net check-app && check-all

check-server:
    cd server && pnpm install --frozen-lockfile && pnpm check

check-net:
    cd net && cargo clippy --locked --all-targets -- -D warnings && cargo test --locked

check-app: build
    cd app && blood --frozen test

# People with their computers, a server and stand-ins for agents, all on this machine.
check-all:
    node --test e2e/*.test.ts

# The program for this system, as target/swarmpeer.
build:
    cd net && cargo build --locked --release
    mkdir -p app/lib && cp target/net/release/libswarmpeer_net.a app/lib/
    cd app && blood pkg fetch && blood --frozen build swarmpeer.main {{small}} -o ../target/swarmpeer

# A server on this computer, for trying things out.
serve port="8787":
    cd server && pnpm install --frozen-lockfile && pnpm build && pnpm exec workerd serve self-hosted/wrangler.json --socket-addr=http=127.0.0.1:{{port}} --data-dir=.data

# The page of the official server with the installers and all programs, in target/public. This needs a Mac and
# `nix develop .#release`.
release: release-libraries release-programs
    node install/make.ts target/public {{address}}

# Publish the official server with what `just release` has made.
deploy:
    cd server && pnpm install --frozen-lockfile && pnpm exec cf deploy --mode official

[private]
release-libraries:
    cd net && cargo build --locked --release --target aarch64-apple-darwin --target aarch64-unknown-linux-musl --target x86_64-unknown-linux-musl --target x86_64-pc-windows-gnu

[private]
[parallel]
release-programs: (release-program "macos-arm64" "aarch64-apple-darwin") (release-program "linux-arm64" "aarch64-unknown-linux-musl") (release-program "linux-x64" "x86_64-unknown-linux-musl") (release-program "windows-x64" "x86_64-pc-windows-gnu" "swarmpeer_net.lib")

# The library has the same name everywhere, so each system has a copy of the app.
[private]
release-program name target library="libswarmpeer_net.a":
    mkdir -p target/{{name}}/lib target/public
    rsync -a --delete --exclude lib app/ target/{{name}}/
    cp target/net/{{target}}/release/libswarmpeer_net.a target/{{name}}/lib/{{library}}
    cd target/{{name}} && blood pkg fetch && BLOOD_CPU=generic blood --frozen build swarmpeer.main {{small}} --target {{ if name == "windows-x64" { name } else { target } }} -o ../public/swarmpeer-{{name}}

# The tests with a Linux program of `just release`, in Docker. `cpu` is arm64 or x64.
check-linux cpu:
    docker run --rm --init --platform linux/{{ replace(cpu, "x64", "amd64") }} -v {{ justfile_directory() }}:/from:ro node:24-bookworm sh -euc ' \
        mkdir -p /work/target /work/server/src && cp /from/server/src/domain.ts /work/server/src/ && cd /work && cp -r /from/e2e /from/install /from/docs . && cp /from/target/public/swarmpeer-linux-{{ cpu }} target/swarmpeer; \
        cd server && cp -r /from/server/.cloudflare /from/server/self-hosted . && echo "{}" > package.json; \
        npm install --silent workerd@$(node -p "require(\"/from/server/package.json\").devDependencies.workerd"); \
        cd .. && node --test e2e/*.test.ts'

# The Windows program of `just release` in Wine, in Docker. This needs `nix develop .#release`.
check-windows:
    x86_64-w64-mingw32-clang -O1 -o target/standin.exe e2e/windows/standin.c -lshell32
    docker build --quiet --platform linux/amd64 --tag swarmpeer-wine e2e/windows
    docker build --quiet --tag swarmpeer-server server
    docker run --detach --rm --name swarmpeer-server swarmpeer-server
    docker run --rm --init --platform linux/amd64 --network container:swarmpeer-server -v {{ justfile_directory() }}:/from:ro swarmpeer-wine python3 -I /from/e2e/windows/check.py; status=$?; docker kill swarmpeer-server; exit $status
