#!/usr/bin/env bash
# Build the fondasi_cf entry as a freestanding wasm32 cdylib for the
# Cloudflare Worker host. app.wasm is a gitignored build artifact.
set -euo pipefail
cd "$(dirname "$0")/.."
blood build --release --target wasm32-unknown-unknown --emit cdylib \
  fondasi_cf.main -o cf/src/app.wasm
ls -lh cf/src/app.wasm
printf 'gzip bytes: '
gzip -c cf/src/app.wasm | wc -c
