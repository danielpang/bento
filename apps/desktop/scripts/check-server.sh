#!/bin/sh
# Starts a packaged app's local server with its own Node and Postgres, and waits for it to answer.
# It has to run on the architecture the app was built for.
#
#   scripts/check-server.sh path/to/Bento.app
set -eu

sidecar="$1/Contents/Resources/sidecar"
export BENTO_DATA_DIR="${BENTO_DATA_DIR:-$(mktemp -d)}"
export BENTO_SIDECAR_PORT="${BENTO_SIDECAR_PORT:-47911}"

# The server stops when its stdin closes.
sleep 280 | "$sidecar/bin/node" "$sidecar/bin/sidecar.mjs" &
for _ in $(seq 1 120); do
  # A bounded request, so one that is never answered cannot outlast the check.
  if curl -fsS --max-time 5 "http://127.0.0.1:$BENTO_SIDECAR_PORT/api/health" > /dev/null 2>&1; then
    echo 'The signed local server started.'
    pkill -f "sleep 280" || true
    wait || true
    exit 0
  fi
  sleep 1
done
echo '::error::The signed local server did not start in two minutes.'
exit 1
