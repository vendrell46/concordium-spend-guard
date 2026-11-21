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
(cd guard && cargo concordium build --schema-embed --out "$OUT" -- "$@")
CARGO_CONCORDIUM_TEST_MODULE_OUTPUT_PATH="$OUT" \
    cargo test -p ccd-spend-guard --test guard --test deployable "$@" -- --include-ignored --nocapture
# (--nocapture prints the module reference and the energy each call used on
# this module.) The schema build in target/concordium is now cargo-concordium's
# plain one: run scripts/ccd-test.sh again before a bare `cargo test`.
