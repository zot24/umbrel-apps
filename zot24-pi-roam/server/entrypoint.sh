#!/bin/bash
set -euo pipefail

# Umbrel mounts ${APP_DATA_DIR}/data as root-owned. Pi Roam requires private
# (0700) data/state/cache directories and a non-group/world-writable config
# directory owned by the runtime user (node, UID 1000).
mkdir -p \
  /data/.config \
  /data/.local/share \
  /data/.local/state \
  /data/.cache \
  /data/workspaces \
  /tmp/pi-roam-runtime

chown -R node:node /data /tmp/pi-roam-runtime
chmod 0700 /data/.config /data/.local/share /data/.local/state /data/.cache /tmp/pi-roam-runtime

if [ -d /data/.config/pi ]; then
  chmod -R go-rwx /data/.config/pi
fi

export HOME=/data
export XDG_CONFIG_HOME=/data/.config
export XDG_DATA_HOME=/data/.local/share
export XDG_STATE_HOME=/data/.local/state
export XDG_CACHE_HOME=/data/.cache
export XDG_RUNTIME_DIR=/tmp/pi-roam-runtime
export PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
export NODE_PATH=/usr/local/lib/node_modules

exec gosu node node /app/proxy.mjs
