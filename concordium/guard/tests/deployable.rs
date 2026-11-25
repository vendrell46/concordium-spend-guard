//! The module we deploy, as cargo-concordium 5 builds it (wasm-opt run, the
//! schema embedded), checked for what only it can get wrong.
//!
//! `scripts/ccd-deployable.sh` builds it, then runs the guard's whole suite
//! against it (`tests/guard.rs` loads the module that
//! `CARGO_CONCORDIUM_TEST_MODULE_OUTPUT_PATH` names) with these tests
//! included. They're ignored otherwise, since a plain `cargo test` has no
//! such module.

use base64::Engine as _;
use concordium_contracts_common::to_bytes;
use concordium_smart_contract_engine::utils::get_embedded_schema_v1;
use concordium_smart_contract_testing::{
    CONTRACT_MODULE_OUTPUT_PATH_ENV_VAR, ModuleReference, module_load_v1, module_load_v1_raw,
};

const PLAIN: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../target/wasm32v1-none/release/ccd_spend_guard.wasm"
);
const COMMITTED: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../schema/ccd_spend_guard.schema.b64"
);
/// The chain's limit for a version 1 module.
const MAX_MODULE_BYTES: usize = 8 * 65_536;

/// The module's reference and its Wasm bytes.
fn deployable() -> (ModuleReference, Vec<u8>) {
    let path = std::env::var_os(CONTRACT_MODULE_OUTPUT_PATH_ENV_VAR).unwrap_or_else(|| {
        panic!("{CONTRACT_MODULE_OUTPUT_PATH_ENV_VAR} is not set: run scripts/ccd-deployable.sh")
    });
    let module = module_load_v1(&path).unwrap_or_else(|e| panic!("{path:?}: {e}"));
    let bytes: &Vec<u8> = module.source.as_ref();
    (module.get_module_ref(), bytes.clone())
}

fn plain() -> (ModuleReference, Vec<u8>) {
    let module = module_load_v1_raw(PLAIN).expect("the plain build: scripts/ccd-test.sh");
    let bytes: &Vec<u8> = module.source.as_ref();
    (module.get_module_ref(), bytes.clone())
}

#[test]
#[ignore = "needs the deployable module: scripts/ccd-deployable.sh"]
fn the_embedded_schema_is_the_committed_one() {
    let (_, wasm) = deployable();
    let embedded = get_embedded_schema_v1(&wasm).expect("cargo-concordium embedded a schema");
    let committed = std::fs::read_to_string(COMMITTED).expect("the committed schema");
    let committed = base64::engine::general_purpose::STANDARD
        .decode(committed.trim_end())
        .expect("base64");
    // Wallets and CCDExplorer read the embedded copy; the client and the
    // record export read the committed one. They must be the same bytes.
    assert!(
        to_bytes(&embedded) == committed,
        "the deployable module's schema ({} bytes) isn't the committed one ({} bytes)",
        to_bytes(&embedded).len(),
        committed.len()
    );
}

/// Where `needle` occurs in `hay`.
fn positions(hay: &[u8], needle: &[u8]) -> Vec<usize> {
    hay.windows(needle.len())
        .enumerate()
        .filter_map(|(i, w)| (w == needle).then_some(i))
        .collect()
}

#[test]
#[ignore = "needs the deployable module: scripts/ccd-deployable.sh"]
fn the_deployable_module_carries_no_local_path() {
    let (_, wasm) = deployable();
    // Panic locations in the registry crates name their source files. Built
    // without scripts/ccd-deployable.sh's remap they are absolute paths under
    // CARGO_HOME, which would publish this machine's paths (its user name
    // among them) on chain.
    let crates = positions(&wasm, b"/registry/src/");
    assert!(
        !crates.is_empty(),
        "no registry crate path at all: has the check gone stale?"
    );
    for at in crates {
        assert!(
            at >= 6 && &wasm[at - 6..at] == b"/cargo",
            "a registry crate path not under /cargo: {:?}",
            String::from_utf8_lossy(&wasm[at.saturating_sub(60)..at + 14])
        );
    }
    let mut local: Vec<Vec<u8>> = [&b"/Users/"[..], b"/home/", b"/private/", b"/tmp/", b"C:\\"]
        .iter()
        .map(|s| s.to_vec())
        .collect();
    for var in ["HOME", "CARGO_HOME", "USER"] {
        if let Some(v) = std::env::var_os(var).filter(|v| v.len() >= 4) {
            local.push(v.into_encoded_bytes());
        }
    }
    for needle in &local {
        assert!(
            positions(&wasm, needle).is_empty(),
            "the module contains {:?}",
            String::from_utf8_lossy(needle)
        );
    }
}

#[test]
#[ignore = "needs the deployable module: scripts/ccd-deployable.sh"]
fn the_suite_runs_on_the_deployable_module_not_the_plain_build() {
    let (module_ref, wasm) = deployable();
    let (plain_ref, plain_wasm) = plain();
    // If the variable pointed at the plain build, the suite would have
    // tested that again: the deployable one is smaller (wasm-opt) and
    // carries the schema.
    assert_ne!(module_ref, plain_ref);
    assert!(wasm.len() < plain_wasm.len());
    assert!(get_embedded_schema_v1(&plain_wasm).is_err());
    assert!(wasm.len() <= MAX_MODULE_BYTES);
    println!(
        "deployable module: {module_ref} ({} bytes; the plain build is {} bytes)",
        wasm.len(),
        plain_wasm.len()
    );
}
