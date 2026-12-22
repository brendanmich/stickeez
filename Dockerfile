# Stickeez server, serving the PWA. Build from the repo root:
#   docker build -t stickeez .
# It lives at the root because Heroku always builds from the Dockerfile's own directory.
FROM node:24-trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@10.34.10
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/crypto/package.json packages/crypto/
COPY server/package.json server/
COPY web/package.json web/
RUN pnpm install --frozen-lockfile
COPY packages/shared packages/shared
COPY packages/crypto packages/crypto
COPY server server
COPY web web
RUN pnpm -r build \
 && pnpm --filter @stickeez/server deploy --prod --legacy /out \
 && mkdir -p /data

# Distroless: no shell or package manager. Runs as the unprivileged "nonroot" user (65532).
FROM gcr.io/distroless/nodejs24-debian13:nonroot
WORKDIR /app
COPY --from=build /out /app
COPY --from=build /src/web/dist /app/web
COPY --from=build --chown=65532:65532 /data /data
# No STICKEEZ_PORT here: it would override the PORT that Heroku and similar hosts assign. The
# default is 8080.
ENV NODE_ENV=production \
    STICKEEZ_DATA_DIR=/data \
    STICKEEZ_WEB_DIR=/app/web \
    STICKEEZ_HOST=0.0.0.0
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# The image's entrypoint is node, so CLI commands are e.g.:
#   docker compose run --rm stickeez dist/cli.js user list
CMD ["dist/cli.js", "serve"]
