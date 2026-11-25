#!/bin/sh
# Builds the guard as it will be deployed and tests that module, so what we
# deploy is what we tested. Runs scripts/ccd-test.sh first (the plain builds,
# the schema and every test), then builds the deployable module with
# cargo-concordium 5 (wasm-opt run, the schema embedded) into
# concordium/target/deployable, and runs the guard's whole suite again
# against it, with tests/deployable.rs included.
#
# cargo-concordium must be on PATH. Install it into a directory of its own:
#   cargo install --locked cargo-concordium --version 5.0.0 --root <dir>
# and put <dir>/bin on PATH. Extra arguments go to every cargo command
# (e.g. --offline --locked).
set -eu
cd "$(dirname "$0")/.."
scripts/ccd-test.sh "$@"
cd concordium
OUT="$PWD/target/deployable/ccd_spend_guard.wasm.v1"
mkdir -p "$(dirname "$OUT")"
cargo concordium --version
# The registry crates' panic locations are absolute paths under CARGO_HOME,
# so the module would publish this machine's paths (its user name among
# them) on chain, and differ from one machine to the next. Map them to
# /cargo. Our own crate's paths are already relative. tests/deployable.rs
# refuses a module that still carries a local path. (This replaces any
# RUSTFLAGS of the caller's for that build, which is what a module meant to
# be the same everywhere wants.)
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
(cd guard && CARGO_ENCODED_RUSTFLAGS="--remap-path-prefix=$CARGO_HOME_DIR=/cargo" \
    cargo concordium build --schema-embed --out "$OUT" -- "$@")
CARGO_CONCORDIUM_TEST_MODULE_OUTPUT_PATH="$OUT" \
    cargo test -p ccd-spend-guard --test guard --test deployable "$@" -- --include-ignored --nocapture
# (--nocapture prints the module reference and the energy each call used on
# this module.) The schema build in target/concordium is now cargo-concordium's
# plain one: run scripts/ccd-test.sh again before a bare `cargo test`.
