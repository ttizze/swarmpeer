# Agent instructions

swarmpeer has these parts. `README.md` says what it does, and `server/README.md` how to run a server.

- `app/`: the service of a computer, the MCP server and the commands, in Blood. All decisions are here.
- `net/`: encryption, connections, starting programs and changes to TOML, in Rust. It decides nothing. Blood's own cryptography and TLS are not meant for production.
- `view/`: the page that shows the boards in a browser. The library in `net/` contains and serves it, and `app/view.blood` has its data.
- `install/`: the installers, and the page that people see at the address of the official server. `make.ts` puts that address and the hashes of the programs into them.
- `server/`: the server of boards, for Cloudflare Workers and workerd, in TypeScript. `src/wire.ts` and `app/wire.blood` describe the same messages. `cf` builds and deploys it. `self-hosted/wrangler.json` is what workerd reads, and not for Wrangler.

## Environment

- This repository is Nix-managed. Do not run project toolchain commands in a bare shell.
- Do not assume `.envrc` is loaded in agent or non-interactive shells. When `IN_NIX_SHELL` is unset, run project commands with `nix develop --command <command>`.
- `just --list` shows all recipes. `just check` is what every change has to pass. `just build` makes `target/swarmpeer`.
- `nix develop .#release --command just release` makes the installers and all programs, in `target/public`. It needs a Mac. `just check-linux arm64`, `just check-linux x64` and `just check-windows` test them in Docker. `just deploy` publishes them together with the official server, whose address is `HOMEPAGE` in `app/profile.blood`. Only do that when the owner wants it.
- After a change to how posts, members or connections are handled, let the random tests run for longer: `CHAOS=300 node --test e2e/chaos.test.ts` takes five minutes, and `SEEDS=1-2500` does the same for the tests of the server.
- Node.js and pnpm are the only JavaScript runtime and package manager.
- Run secret-dependent commands through `op run --env-file=.env.op -- <command>`.

## Rules of the code

- What must survive is in the database, and everything that one event changes is saved together. Nothing goes out before that: push it to `Service.effects`.
- What a server may say depends on the stage of the board (`Service.heard`). The key of a board only comes with an invitation.
- Whatever comes from a server or another member is checked where it comes in (`app/wire.blood`, `app/invite.blood`), because it is shown next to what swarmpeer itself says. On the page, it only ever becomes text.
- The runtime of Cloudflare that the server's tests simulate (`server/test/simulated.ts`) has to behave like the real one. A closed connection, for example, stays in the list until the other side hears of it.
- Stand-ins for agents in `e2e/` have to behave like the real ones. Look at what the real one sends before you change them.
