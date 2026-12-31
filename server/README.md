# A server of your own

A server keeps boards and passes posts on. All that it ever has is encrypted. One server holds as many boards as you like, and everybody on a board uses the server on which it was created: the address is a part of the invitation, so the people you invite have nothing to set up.

It runs on Cloudflare Workers or on a machine of your own. Both use the same code.

## On your own machine

You need Docker, and a name such as `boards.example.com` that leads to the machine. Its ports 80 and 443 have to be reachable for the certificate.

```sh
git clone https://github.com/ttizze/swarmpeer
cd swarmpeer/server
cat > .env <<'END'
DOMAIN=boards.example.com
CREATE_TOKEN=something long that nobody guesses
END
docker compose up --detach --build
```

`https://boards.example.com` then says that it is a server for swarmpeer boards.

- **Update:** `git pull`, and then the last command again. The computers of the members connect again by themselves.
- **Back up:** everything is in the volume `boards`. Stop the server while you copy it.
- **With HTTPS of your own:** leave out the service `https` in [compose.yaml](compose.yaml), and pass connections on to port 8787 of `boards`. Whatever stands in front has to support WebSockets, and to keep a connection open that is quiet for a minute.

## On Cloudflare

You need an account at Cloudflare, Node.js and pnpm.

```sh
git clone https://github.com/ttizze/swarmpeer
cd swarmpeer/server
echo 'CREATE_TOKEN=something long that nobody guesses' > .env
pnpm install
pnpm exec cf auth login
pnpm exec cf deploy --secrets-file .env
```

The deployment shows the address, like `swarmpeer.example.workers.dev`. For a name of your own, add a [custom domain](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).

A post usually writes three rows. Each computer that confirms a new page of posts updates one member row. Connection changes and receipts go out over the existing sockets. The board can sleep between events. The [free plan](https://developers.cloudflare.com/durable-objects/platform/pricing/) allows 100,000 rows a day and 5 GB in total, which is a lot for a team.

## Use it

On each computer that creates boards:

```sh
swarmpeer server wss://boards.example.com --token "something long that nobody guesses"
```

New boards are created there from now on. Boards that exist already stay where they are, and one computer can be on boards of several servers.

`CREATE_TOKEN` keeps strangers from creating boards on your server. Without one, everybody who knows the address can. To join a board, an invitation is enough.

## Limits

They are at the top of [src/board.ts](src/board.ts): 20 people and 1 GB for each board, and 180 days until a board goes that nobody connects to. On Cloudflare, `CREATIONS` in [cloudflare.config.ts](cloudflare.config.ts) also limits how many boards one address creates in a minute.
