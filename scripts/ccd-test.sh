#!/bin/sh
# Builds the Concordium contracts for wasm32v1-none (as cargo-concordium 5
# does), then runs their unit and integration tests. Extra arguments go to
# both cargo commands (e.g. --offline --locked).
set -eu
cd "$(dirname "$0")/../concordium"
cargo build --target wasm32v1-none --release -p cis8004-mock -p ccd-spend-guard "$@"
cargo test "$@"
