#!/usr/bin/env bash
# Build the Blood probe as a freestanding wasm32 cdylib and place it
# where the Worker entry imports it. The .wasm is a build artifact
# (gitignored); re-run this after editing ../src/*.blood.
set -euo pipefail
cd "$(dirname "$0")/.."
blood build --release --target wasm32-unknown-unknown --emit cdylib \
  bsqlite_probe.main -o cf/src/app.wasm
(cd ../http-wasm-probe && blood build --release \
  --target wasm32-unknown-unknown --emit cdylib http_probe.main \
  -o ../bsqlite-wasm-probe/cf/src/http.wasm)
ls -lh cf/src/app.wasm
printf 'gzip bytes: '
gzip -c cf/src/app.wasm | wc -c
