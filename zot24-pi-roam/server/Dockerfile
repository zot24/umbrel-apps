FROM node:26.15.1-bookworm

# Dev tools + runtime deps for coding agents and gosu for dropping privileges.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        ca-certificates \
        curl \
        git \
        gosu \
        jq \
        libatomic1 \
        openssh-client \
        procps \
        python3 \
        python3-pip \
        ripgrep \
        tmux \
        unzip \
        wget \
    && rm -rf /var/lib/apt/lists/* \
    && gosu nobody true

ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV NODE_PATH=/usr/local/lib/node_modules

# Install official Pi Roam and Playwright globally, plus Chromium + OS libs.
RUN npm install -g @earendil-works/pi-roam@1.11.0 playwright --no-audit --no-fund \
    && npx playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /root/.npm /var/lib/apt/lists/*

WORKDIR /app
COPY proxy.mjs /app/proxy.mjs
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 8799

# Start as root so entrypoint can chown the Umbrel-mounted /data volume to
# node (UID 1000), then exec gosu node.
ENTRYPOINT ["/entrypoint.sh"]
