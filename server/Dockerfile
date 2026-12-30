# A server for boards on a machine of your own. Keep /data, and let something with HTTPS stand in front of it.
FROM node:24-slim AS build
WORKDIR /server
# The build starts workerd too, which does not run without certificates.
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates && npm install --global pnpm@11
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY cloudflare.config.ts vite.config.ts ./
COPY src src
RUN pnpm build && cp "$(node -p 'require("workerd").default')" .

FROM debian:trixie-slim
RUN apt-get update && apt-get install --yes --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --home-dir /data swarmpeer
COPY --from=build /server/workerd /usr/local/bin/
COPY --from=build /server/.cloudflare/output /server/.cloudflare/output
COPY self-hosted /server/self-hosted
USER swarmpeer
VOLUME /data
EXPOSE 8787
# Only those who know CREATE_TOKEN can create boards. Without one, everybody who reaches this server can.
ENV CREATE_TOKEN=""
CMD ["sh", "-c", "printf 'CREATE_TOKEN=%s\\n' \"$CREATE_TOKEN\" > /tmp/env && exec workerd serve /server/self-hosted/wrangler.json --socket-addr='http=*:8787' --data-dir=/data --env-file=/tmp/env"]
