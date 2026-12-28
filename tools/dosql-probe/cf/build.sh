#!/usr/bin/env bash
# Build the dosql probe wasm (gitignored artifact -> cf/src/app.wasm).
set -euo pipefail
cd "$(dirname "$0")/.."
blood build --release --target wasm32-unknown-unknown --emit cdylib \
  dosql_probe.main -o cf/src/app.wasm
ls -lh cf/src/app.wasm
