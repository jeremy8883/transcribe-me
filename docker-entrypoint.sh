#!/bin/sh
# Make the data dir writable by the unprivileged `node` user, then drop root.
# Home Assistant starts add-ons as root with a root-owned /data; plain Docker
# bind mounts may be owned by anyone. If we're already non-root (e.g. started
# with --user), just run.
set -e
if [ "$(id -u)" = "0" ]; then
  dir="${DATA_DIR:-/data}"
  mkdir -p "$dir"
  chown -R node:node "$dir"
  exec setpriv --reuid=node --regid=node --init-groups "$@"
fi
exec "$@"
