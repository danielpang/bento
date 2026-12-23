#!/bin/sh
# Runs the Tear models (crates/bento-app/src/tear_models.rs) against the app's real state code.
#   scripts/tear.sh                      every model, 200 trials each
#   scripts/tear.sh --test draft-unicode one model
#   scripts/tear.sh --test ID --replay TOKEN
# Needs the tear CLI 0.4.0: on PATH, named by $TEAR, or fetched with npx.
set -eu
cd "$(dirname "$0")/.."
cargo build -p bento-app --features tear
host="${CARGO_TARGET_DIR:-$PWD/target}/debug/bento-desktop"
if [ -z "${TEAR:-}" ]; then
  if command -v tear >/dev/null 2>&1; then TEAR=tear; else TEAR="npx -y @anomaly/tear@0.4.0"; fi
fi
case " $* " in
  *" --replay "* | *" --runs "*) exec $TEAR test --host "$host" "$@" ;;
  *) exec $TEAR test --host "$host" --runs 200 "$@" ;;
esac
