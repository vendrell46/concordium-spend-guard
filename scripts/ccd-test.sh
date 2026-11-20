#!/bin/sh
# Builds the Concordium contracts for wasm32v1-none (as cargo-concordium 5
# does), then runs their unit and integration tests. Extra arguments go to
# every cargo command (e.g. --offline --locked).
set -eu
cd "$(dirname "$0")/../concordium"
cargo build --target wasm32v1-none --release -p cis8004-mock -p ccd-spend-guard "$@"
# The schema build, as cargo-concordium 5 does it: the guard again with
# concordium-std's schema functions, into target/concordium. tests/schema.rs
# runs them.
cargo build --target wasm32v1-none --release -p ccd-spend-guard \
    --target-dir target/concordium --features concordium-std/build-schema "$@"
cargo test "$@"
