# syntax=docker/dockerfile:1

# Runs Cloudflare Workers with workerd, Cloudflare's open-source Workers
# runtime, behind a small Node host (server.mjs): routing, cron triggers,
# deploys and the status page.
#
# Multi-arch: buildx for linux/amd64 and linux/arm64. npm installs the
# workerd binary for the build platform (@cloudflare/workerd-linux-64 or
# -linux-arm64), pinned with its integrity hash in package-lock.json.
# workerd needs glibc, so the base is Debian, not Alpine.

FROM node:22-bookworm-slim@sha256:de170b39439eb0e5a3444ad7d60b015614a381e10fecae2e30ec9e735122f38d

# workerd's outbound TLS loads the system CA store.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: workerd's postinstall only runs the binary to check it,
# which would run the arm64 binary under emulation in the amd64 builder.
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts \
    && npm cache clean --force \
    && node --input-type=module -e "import w from 'workerd'; import fs from 'node:fs'; fs.accessSync(w.default, fs.constants.X_OK); console.log('workerd', w.version)"

COPY server.mjs control.js index.html ./
COPY lib ./lib

# The node user is uid 1000, the owner of the app data folder on an Umbrel.
RUN mkdir -p /data && chown node:node /data
USER node
ENV NODE_ENV=production DATA_DIR=/data RUN_DIR=/tmp/workerd
EXPOSE 8790 8791
STOPSIGNAL SIGTERM
CMD ["node", "server.mjs"]
